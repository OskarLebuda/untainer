// End to end against Docker Hub: `pnpm test:e2e`. Not part of `vp test` or the VM tests, because
// it downloads about 180 MB on a cold cache and Docker Hub rate-limits anonymous pulls.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vite-plus/test';
import { build } from '../src/build/build.ts';
import { createRuntime, loadImage, type Runtime } from '../src/node.ts';
import { E2E_IMAGES } from './support/e2e-images.ts';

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
  test(`${E2E_IMAGES.node} builds and runs as its own user`, async () => {
    const dir = await buildTwice(E2E_IMAGES.node, 'node');
    // what is installed, with licenses: Alpine's packages and npm, which the image installs globally
    const { packages, config } = JSON.parse(readFileSync(join(dir, 'packages.json'), 'utf8')) as {
      packages: Array<{ manager: string; name: string; license: string }>;
      config: Array<{ source: string; key: string; value: string }>;
    };
    // node itself is no package: the image config says its version
    expect(config).toContainEqual(
      expect.objectContaining({
        source: 'env',
        key: 'NODE_VERSION',
        value: expect.stringMatching(/^24\./),
      }),
    );
    expect(packages).toContainEqual(
      expect.objectContaining({ manager: 'apk', name: 'musl', license: 'MIT' }),
    );
    expect(packages).toContainEqual(expect.objectContaining({ manager: 'npm', name: 'npm' }));
    const rt = await createRuntime({ images: [loadImage(dir)] });
    runtimes.push(rt);
    const app = await rt.run(E2E_IMAGES.node, {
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

  test(`${E2E_IMAGES.postgres} answers select 1 through exec`, async () => {
    const dir = await buildTwice(E2E_IMAGES.postgres, 'postgres');
    const rt = await createRuntime({ images: [loadImage(dir)] });
    runtimes.push(rt);
    const db = await rt.run('postgres', { env: { POSTGRES_PASSWORD: 'dev' } });
    await db.ready({ timeout: 120_000 });
    const r = await db.exec('psql', ['-U', 'postgres', '-tAc', 'select 1'], { user: 'postgres' });
    expect(r).toMatchObject({ stdout: '1\n', exitCode: 0 });
    expect(await db.stop()).toEqual({ exitCode: 0, signal: null });
  });
});
