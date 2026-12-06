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
let manifest: Manifest;

beforeAll(async () => {
  const tar = join(work, 'hello.tar');
  writeFileSync(tar, writeTar(await helloLayer(defaultCacheDir())));
  const builder = await Builder.start({ cacheDir: defaultCacheDir() });
  try {
    const result = await buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      { outDir: dir, builder, probe: 'http:8080/', snapshot: true },
    );
    manifest = result.manifest;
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
