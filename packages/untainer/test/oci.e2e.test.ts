// End to end against Docker Hub: `pnpm test:e2e`. Not part of `vp test` or the VM tests, because
// it downloads about 180 MB on a cold cache and Docker Hub rate-limits anonymous pulls.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vite-plus/test';
import { build } from '../src/build/build.ts';
import { createRuntime, loadImage, type Runtime } from '../src/node.ts';

const out = mkdtempSync(join(tmpdir(), 'untainer-e2e-'));
const runtimes: Runtime[] = [];

afterAll(async () => {
  await Promise.all(runtimes.map((rt) => rt.shutdown({ timeout: 2000 })));
});

/**
 * Build a Docker Hub image twice and check that both builds give the same layer.
 *
 * @param ref - The image reference.
 * @param name - Directory name for the output.
 * @returns The first build's image directory.
 */
async function buildTwice(ref: string, name: string): Promise<string> {
  const first = await build(ref, { outDir: join(out, name) });
  const second = await build(ref, { outDir: join(out, `${name}-again`) });
  expect(second.manifest.layers).toEqual(first.manifest.layers);
  return first.dir;
}

describe('images from Docker Hub', () => {
  test('node:24-alpine builds and runs as its own user', async () => {
    const dir = await buildTwice('node:24-alpine', 'node');
    const rt = await createRuntime({ images: [loadImage(dir)] });
    runtimes.push(rt);
    const app = await rt.run('node:24-alpine', {
      user: 'node',
      cmd: [
        'node',
        '-e',
        'require("http").createServer((q, s) => s.end("ok " + process.getuid())).listen(3000)',
      ],
      probe: 'http:3000/',
    });
    await app.ready({ timeout: 60_000 });
    expect(await (await app.fetch('/', { port: 3000 })).text()).toBe('ok 1000');
    await app.stop();
  });

  test('postgres:17-alpine answers select 1 through exec', async () => {
    const dir = await buildTwice('postgres:17-alpine', 'postgres');
    const rt = await createRuntime({ images: [loadImage(dir)] });
    runtimes.push(rt);
    const db = await rt.run('postgres', { env: { POSTGRES_PASSWORD: 'dev' } });
    await db.ready({ timeout: 120_000 });
    const r = await db.exec('psql', ['-U', 'postgres', '-tAc', 'select 1'], { user: 'postgres' });
    expect(r).toMatchObject({ stdout: '1\n', exitCode: 0 });
    expect(await db.stop()).toEqual({ exitCode: 0, signal: null });
  });
});
