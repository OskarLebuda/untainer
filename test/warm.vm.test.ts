// A warm start: the hello image built with --snapshot (the VM saved with its httpd ready), then
// resumed by createRuntime({ warmStart: true }) with the container running, in a worker or on the
// main thread as the suite runs (UNTAINER_WORKER=0).
//   pnpm test:vm
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { buildFromLayers, defaultCacheDir } from '../src/build/build.ts';
import { Builder } from '../src/build/builder.ts';
import { writeTar } from '../src/build/tar.ts';
import { createRuntime, loadImage, type Runtime } from '../src/node.ts';
import type { Manifest } from '../src/types/manifest.ts';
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

test('a warm start that does not fit (another memoryMiB) boots and starts as usual', async () => {
  const image = await loadImage(dir);
  const log: string[] = [];
  const rt = await createRuntime({
    images: [image],
    warmStart: true,
    memoryMiB: manifest.snapshot!.memoryMiB + 64,
    log: (l) => log.push(l),
  });
  try {
    expect(log.join('\n')).toMatch(/warm start: memoryMiB .*; booting instead/);
    const c = await rt.run(image);
    await c.ready({ timeout: 60_000 });
    expect(await (await c.fetch('/')).text()).toContain('hello from untainer');
  } finally {
    await rt.shutdown();
  }
});
