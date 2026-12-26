// A warm start: the hello image built with --snapshot (the VM saved with its httpd ready), then
// resumed by createRuntime({ warmStart: true }) with the container running, in a worker or on the
// main thread as the suite runs (UNTAINER_WORKER=0).
//   pnpm test:vm
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledKernelUrl } from 'unkernel/node';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { buildFromLayers, defaultCacheDir } from '../src/build/build.ts';
import { Builder } from '../src/build/builder.ts';
import { writeTar } from '../src/build/tar.ts';
import {
  createChunkCache,
  createRuntime,
  loadImage,
  memoryStore,
  type Runtime,
  type RunOptions,
} from '../src/node.ts';
import type { Manifest } from '../src/types/manifest.ts';
import type { RuntimeOptions } from '../src/types/runtime.ts';
import { definePlugin } from '../src/kit.ts';
import { HELLO_CONFIG, helloLayer } from './support/images.ts';

const work = mkdtempSync(join(tmpdir(), 'untainer-warm-'));
const dir = join(work, 'hello');
// a variable given to the build, standing in for a secret: its value must not reach the manifest
const SECRET = { UNTAINER_TEST_SECRET: 'not-in-the-manifest-4f1c' };
let manifest: Manifest;
const warnings: string[] = [];
let builtAt = 0;

beforeAll(async () => {
  const tar = join(work, 'hello.tar');
  writeFileSync(tar, writeTar(await helloLayer(defaultCacheDir())));
  const builder = await Builder.start({ cacheDir: defaultCacheDir() });
  try {
    const result = await buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      {
        outDir: dir,
        builder,
        probe: 'http:8080/',
        snapshot: true,
        profileEnv: SECRET,
        onWarning: (w) => warnings.push(w),
      },
    );
    manifest = result.manifest;
    builtAt = Date.now();
  } finally {
    await builder.close();
  }
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

test('a build with snapshot saves the VM with the container ready, and describes it', () => {
  const snapshot = manifest.snapshot!;
  expect(snapshot).toMatchObject({
    file: 'snapshot.zst',
    memoryMiB: manifest.profile?.memoryMiB,
    mounts: [`/run/unc/img/${manifest.layers[0]!.digest.slice('sha256:'.length)}`],
    container: { name: 'hello', argv: HELLO_CONFIG.Cmd, probe: 'http:8080/', ports: [8080] },
  });
  expect(existsSync(join(dir, 'snapshot.zst'))).toBe(true);
  expect(readFileSync(join(dir, 'snapshot.zst')).length).toBe(snapshot.bytes);
  // what the build's resume read: one sorted list of chunk indexes for the one layer
  expect(snapshot.chunks).toHaveLength(1);
  expect(snapshot.chunks![0]).toEqual([...snapshot.chunks![0]!].sort((a, b) => a - b));
  // the manifest on disk is the one the build returned
  expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).snapshot).toEqual(snapshot);
});

test('a build with snapshot warns of the environment it saves, by name, and keeps values out of the manifest', () => {
  const warning = warnings.find((w) => w.includes('snapshot.zst'));
  expect(warning).toMatch(/given to the build \(-e\): UNTAINER_TEST_SECRET/);
  expect(warning).toMatch(/from the image: PATH/);
  for (const w of warnings) expect(w).not.toContain(SECRET.UNTAINER_TEST_SECRET);
  expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).not.toContain(
    SECRET.UNTAINER_TEST_SECRET,
  );
  expect(manifest.snapshot!.container).not.toHaveProperty('env');
});

test('warmStart resumes the container running: it answers, runs commands, logs and stops', async () => {
  const image = await loadImage(dir);
  const log: string[] = [];
  const rt: Runtime = await createRuntime({
    images: [image],
    warmStart: true,
    log: (l) => log.push(l),
  });
  try {
    expect(log.filter((l) => l.startsWith('warm start:'))).toEqual([]);
    const c = await rt.run(image);
    expect(c.name).toBe('hello');
    expect(c.state).toBe('running');
    await c.ready({ timeout: 10_000 });
    expect(await (await c.fetch('/')).text()).toContain('hello from untainer');
    expect((await c.exec('cat', ['/www/index.html'])).stdout).toContain('hello from untainer');
    // the environment comes back from the snapshot, not from the manifest
    expect((await c.exec('sh', ['-c', 'echo $UNTAINER_TEST_SECRET'])).stdout.trim()).toBe(
      SECRET.UNTAINER_TEST_SECRET,
    );
    // the output from before the snapshot (httpd's line for the probe's request) is there too
    const lines: string[] = [];
    const reading = (async () => {
      for await (const line of c.logs()) {
        lines.push(line);
        if (lines.length >= 2) break;
      }
    })();
    await Promise.race([reading, new Promise((r) => setTimeout(r, 5000))]);
    expect(lines.join('\n')).toMatch(/response:200/);
    // a second run is a new container, cold, in the same VM
    const other = await rt.run(image, { name: 'second', cmd: ['echo', 'two'] });
    expect((await other.wait()).exitCode).toBe(0);
    expect(await c.stop({ timeout: 5000 })).toMatchObject({ exitCode: 143, signal: 15 });
  } finally {
    await rt.shutdown();
  }
});

/**
 * Resume the snapshot and read what is random and the clock, in the VM and in the container.
 *
 * @returns The bytes and uuids read, and the guest's clock against the host's, in seconds.
 */
async function resumeAndRead(): Promise<{
  vm: string;
  uuid: string;
  container: string;
  skew: number;
}> {
  const image = await loadImage(dir);
  const log: string[] = [];
  const rt = await createRuntime({ images: [image], warmStart: true, log: (l) => log.push(l) });
  try {
    expect(log.filter((l) => l.startsWith('warm start:'))).toEqual([]);
    const c = await rt.run(image);
    const vm = rt.vm as unknown as {
      exec(f: string, a: string[], o: object): Promise<{ stdout: string }>;
    };
    const host = Date.now() / 1000;
    const [date, bytes, uuid] = (
      await vm.exec(
        '/bin/sh',
        [
          '-c',
          'date +%s; od -An -tx1 -N16 /dev/urandom | tr -d " "; cat /proc/sys/kernel/random/uuid',
        ],
        { user: 'root' },
      )
    ).stdout
      .trim()
      .split('\n');
    const container = (await c.exec('sh', ['-c', 'head -c 16 /dev/urandom | md5sum'])).stdout;
    return { vm: bytes!, uuid: uuid!, container, skew: Math.abs(Number(date) - host) };
  } finally {
    await rt.shutdown();
  }
}

test("two resumes of one snapshot draw different random bytes, and the clock is the host's", async () => {
  // the snapshot is older than the bound by now, so a clock left at its time would show
  const wait = builtAt + 3000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const one = await resumeAndRead();
  const two = await resumeAndRead();
  expect(one.vm).not.toBe(two.vm);
  expect(one.uuid).not.toBe(two.uuid);
  expect(one.container).not.toBe(two.container);
  // date prints whole seconds: under 2 s apart
  expect(one.skew).toBeLessThan(2);
  expect(two.skew).toBeLessThan(2);
});

test.each<[string, () => RuntimeOptions, RegExp]>([
  [
    'another memoryMiB',
    () => ({ memoryMiB: manifest.snapshot!.memoryMiB + 64 }),
    /warm start: memoryMiB .*; booting instead/,
  ],
  [
    'a kernel given',
    () => ({ kernel: bundledKernelUrl }),
    /warm start: a kernel given.*; booting instead/,
  ],
])('a warm start that does not fit (%s) boots and starts as usual', async (_, options, why) => {
  const image = await loadImage(dir);
  const log: string[] = [];
  const rt = await createRuntime({
    images: [image],
    warmStart: true,
    ...options(),
    log: (l) => log.push(l),
  });
  try {
    expect(log.join('\n')).toMatch(why);
    const c = await rt.run(image);
    await c.ready({ timeout: 60_000 });
    expect(await (await c.fetch('/')).text()).toContain('hello from untainer');
  } finally {
    await rt.shutdown();
  }
});

/**
 * Poll until a condition holds.
 *
 * @param check - The condition.
 * @param ms - How long to wait at most.
 * @returns A promise that settles once it holds, or after `ms`.
 */
async function until(check: () => boolean, ms: number): Promise<void> {
  for (const end = Date.now() + ms; !check() && Date.now() < end;) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Serve the hello image over HTTP at `/hello/`, recording each request.
 *
 * @param holdSnapshot - Send the snapshot's headers but hold its body, for a fetch to stop.
 * @returns The base URL, the requests, and a way to close the server.
 */
async function serveHello(holdSnapshot = false) {
  const requests: Array<{ path: string; at: number }> = [];
  const held = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, at: Date.now() });
    const path = join(dir, decodeURIComponent(req.url!.slice('/hello/'.length)));
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200);
    if (holdSnapshot && path.endsWith('snapshot.zst')) {
      res.write(readFileSync(path).subarray(0, 1000));
      held.add(res);
      return;
    }
    createReadStream(path).pipe(res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hello/`,
    requests,
    close: () => {
      for (const res of held) res.destroy();
      server.close();
    },
  };
}

test("warmStart 'auto' over HTTP: boots, stores the snapshot after ready, resumes it next time", async () => {
  const { base, requests, close } = await serveHello();
  const store = memoryStore();
  try {
    /**
     * One visit: load the image over HTTP with the shared store and a new cache, start it with
     * 'auto' and the same run() each time.
     *
     * @param wait - Wait for the snapshot to be stored before shutting down.
     * @returns The runtime's log, when the container was ready, and its page.
     */
    const visit = async (wait: boolean) => {
      const log: string[] = [];
      const image = await loadImage(base, { store, cache: createChunkCache() });
      const rt = await createRuntime({
        images: [image],
        warmStart: 'auto',
        log: (l) => log.push(l),
      });
      try {
        const c = await rt.run(image, { env: SECRET });
        await c.ready({ timeout: 60_000 });
        const readyAt = Date.now();
        const text = await (await c.fetch('/')).text();
        if (wait)
          await until(() => log.some((l) => l.includes('stored for the next start')), 60_000);
        return { log: log.filter((l) => l.startsWith('warm start:')), readyAt, text, name: c.name };
      } finally {
        await rt.shutdown();
      }
    };
    const first = await visit(true);
    expect(first.log).toEqual([
      'warm start: the snapshot is not stored; booting, and fetching it once the container is ready',
      'warm start: the snapshot is stored for the next start',
    ]);
    expect(first.text).toContain('hello from untainer');
    // fetched only after the container was ready, once
    const fetched = requests.filter((r) => r.path.endsWith('/snapshot.zst'));
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.at).toBeGreaterThanOrEqual(first.readyAt);
    requests.length = 0;
    const second = await visit(false);
    // resumed: no line about booting, the snapshot's container, and from the network only the
    // manifest
    expect(second.log).toEqual([]);
    expect(second.name).toBe('hello');
    expect(second.text).toContain('hello from untainer');
    expect(requests.map((r) => r.path)).toEqual(['/hello/manifest.json']);
  } finally {
    close();
  }
});

test("shutdown stops 'auto''s fetch of the snapshot, and nothing is stored", async () => {
  const { base, requests, close } = await serveHello(true);
  const store = memoryStore();
  try {
    const log: string[] = [];
    const image = await loadImage(base, { store, cache: createChunkCache() });
    const rt = await createRuntime({ images: [image], warmStart: 'auto', log: (l) => log.push(l) });
    try {
      await (await rt.run(image)).ready({ timeout: 60_000 });
      await until(() => requests.some((r) => r.path.endsWith('/snapshot.zst')), 10_000);
    } finally {
      await rt.shutdown();
    }
    // the fetch is under way, its body held: shutdown aborts it
    expect(requests.filter((r) => r.path.endsWith('/snapshot.zst'))).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(await image.snapshotStored!()).toBe(false);
    expect(log.filter((l) => l.startsWith('warm start:'))).toEqual([
      'warm start: the snapshot is not stored; booting, and fetching it once the container is ready',
    ]);
  } finally {
    close();
  }
});

/**
 * Run the hello image with given options on a runtime that boots or resumes its snapshot, and
 * say what came of it.
 *
 * @param warmStart - Resume the snapshot.
 * @param options - The run's options.
 * @param env - Added to every run by a plugin's `run` hook, if given.
 * @returns The container's name, its variable, its page or exit code, and the warm start's log.
 */
async function runOn(warmStart: boolean, options: RunOptions, env?: Record<string, string>) {
  const image = await loadImage(dir);
  const log: string[] = [];
  const plugins = env
    ? [
        definePlugin({
          name: 'env',
          runtime: { run: (_, o) => ({ ...o, env: { ...o.env, ...env } }) },
        }),
      ]
    : [];
  const rt = await createRuntime({ images: [image], warmStart, plugins, log: (l) => log.push(l) });
  try {
    const c = await rt.run(image, options);
    const own = !options.cmd;
    if (own) await c.ready({ timeout: 60_000 });
    return {
      result: {
        name: c.name,
        secret: own
          ? (await c.exec('sh', ['-c', 'echo $UNTAINER_TEST_SECRET'])).stdout.trim()
          : undefined,
        page: own ? await (await c.fetch('/')).text() : undefined,
        exit: own ? undefined : (await c.wait()).exitCode,
        containers: rt.containers().map((x) => x.name),
      },
      log: log.filter((l) => l.startsWith('warm start:')),
    };
  } finally {
    await rt.shutdown();
  }
}

test.each<[string, RunOptions, Record<string, string> | undefined, string | undefined]>([
  ['the env the snapshot had', { env: SECRET }, undefined, undefined],
  ['another env', { env: { UNTAINER_TEST_SECRET: 'another value' } }, undefined, 'env'],
  ['another command', { cmd: ['sh', '-c', 'exit 3'] }, undefined, 'cmd'],
  ["a plugin's env, the snapshot's", {}, SECRET, undefined],
  ["a plugin's env, another", {}, { UNTAINER_TEST_SECRET: 'from a plugin' }, 'env'],
])(
  'one run() gives the same container on a cold and a resumed runtime: %s',
  async (_, options, env, differs) => {
    const cold = await runOn(false, options, env);
    const warm = await runOn(true, options, env);
    expect(warm.result).toEqual(cold.result);
    expect(cold.log).toEqual([]);
    expect(warm.log).toEqual(
      differs
        ? [
            `warm start: run() gives ${differs} other than the snapshot's container; stopping ` +
              'it and starting the run cold',
          ]
        : [],
    );
  },
);

test("a run given the image's own command starts cold: it has neither the image's ports nor probe", async () => {
  /**
   * Run hello with its own command given, and say what the container has.
   *
   * @param warmStart - Resume the snapshot.
   * @returns Its command and probe, the runtime's containers, and the warm start's log.
   */
  const given = async (warmStart: boolean) => {
    const image = await loadImage(dir);
    const log: string[] = [];
    const rt = await createRuntime({ images: [image], warmStart, log: (l) => log.push(l) });
    try {
      const c = await rt.run(image, { cmd: HELLO_CONFIG.Cmd, env: SECRET });
      return {
        argv: c.spec.argv,
        probe: c.spec.probe,
        containers: rt.containers().map((x) => x.name),
        log: log.filter((l) => l.startsWith('warm start:')),
      };
    } finally {
      await rt.shutdown();
    }
  };
  const cold = await given(false);
  const warm = await given(true);
  expect(warm.argv).toEqual(cold.argv);
  expect(cold.probe).toBeUndefined();
  expect(warm.probe).toBeUndefined();
  expect(warm.containers).toEqual(cold.containers);
  expect(warm.log).toEqual([
    "warm start: run() gives cmd other than the snapshot's container; stopping it and starting the run cold",
  ]);
});
