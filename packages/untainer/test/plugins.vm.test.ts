// The plugins of examples/plugins, at work: a chunk store, a resolver and a build hook, plus the
// runtime's hooks.
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { afterEach, expect, test } from 'vite-plus/test';
import { buildInfo } from '../../../examples/plugins/build-info.ts';
import { countingStore } from '../../../examples/plugins/counting-store.ts';
import { teamResolver } from '../../../examples/plugins/team-resolver.ts';
import { buildFromLayers, defaultCacheDir } from '../src/build/build.ts';
import { writeTar } from '../src/build/tar.ts';
import { definePlugin } from '../src/kit.ts';
import { createChunkCache, createRuntime, loadImage, type Runtime } from '../src/node.ts';
import type { ExitStatus } from '../src/types/container.ts';
import { helloImage } from './fixtures.ts';
import { HELLO_CONFIG, helloImageDir, helloLayer } from './support/images.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

/**
 * Serve directories over HTTP on 127.0.0.1, counting the requests for chunks.
 *
 * @param images - Image directories by name: `/<name>/...` serves `<dir>/...`.
 * @returns The base URL, the chunk requests so far, and a way to close it.
 */
async function serveImages(
  images: Record<string, string>,
): Promise<{ url: string; chunkRequests: () => number; close: () => void }> {
  let chunks = 0;
  const server = createServer((req, res) => {
    const [, name = '', ...rest] = (req.url ?? '/').split('?')[0]!.split('/');
    const dir = images[name];
    const path = normalize(rest.join('/'));
    if (!dir || path.startsWith('..')) return void res.writeHead(404).end();
    if (path.startsWith('chunks/') || path.startsWith('boot/')) chunks++;
    try {
      res.writeHead(200).end(readFileSync(join(dir, path)));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/`,
    chunkRequests: () => chunks,
    close: () => void server.close(),
  };
}

test('a resolver and a chunk store from plugins: the second start reads the store, not the network', async () => {
  const server = await serveImages({ hello: await helloImageDir() });
  try {
    const counting = countingStore();
    const plugins = [teamResolver(server.url), counting.plugin];
    // a cache of its own per runtime, so that the second start has to go to the store
    rt = await createRuntime({ plugins, cache: createChunkCache() });
    const first = await rt.run('team:hello', { name: 'web' });
    await first.ready();
    const fetched = server.chunkRequests();
    expect(fetched).toBeGreaterThan(0);
    expect(counting.counts.puts).toBeGreaterThan(0);
    await rt.shutdown({ timeout: 1000 });

    rt = await createRuntime({ plugins, cache: createChunkCache() });
    const second = await rt.run('team:hello', { name: 'web' });
    await second.ready();
    expect(server.chunkRequests()).toBe(fetched);
    expect(counting.counts.hits).toBeGreaterThan(0);
    // a name the resolver does not take
    await expect(rt.run('team:../x')).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED' });
  } finally {
    server.close();
  }
});

test('a build hook adds a file and an environment variable to the image', async () => {
  const cacheDir = defaultCacheDir();
  const work = mkdtempSync(join(tmpdir(), 'untainer-plugin-build-'));
  try {
    const tar = join(work, 'layer.tar');
    writeFileSync(tar, writeTar(await helloLayer(cacheDir)));
    const result = await buildFromLayers(
      { tars: [tar], name: 'hello', tag: 'stamped', config: HELLO_CONFIG },
      { outDir: join(work, 'image'), cacheDir, plugins: [buildInfo('the plugin test')] },
    );
    expect(result.manifest.config.env.BUILD_INFO).toBe('/etc/build-info.json');
    rt = await createRuntime({ images: [await loadImage(result.dir)] });
    const c = await rt.run('hello', { cmd: ['/bin/sh', '-c', 'cat "$BUILD_INFO"'] });
    await c.wait();
    let out = '';
    for await (const line of c.logs()) out += line;
    expect(JSON.parse(out)).toEqual({ name: 'hello', tag: 'stamped', builtBy: 'the plugin test' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a runtime's hooks see each container start and end", async () => {
  const exits: Array<[string, ExitStatus]> = [];
  const hooks = definePlugin({
    name: 'hooks',
    runtime: {
      run: (image, options) => ({ ...options, env: { ...options.env, FROM_PLUGIN: image.name } }),
      exit: (container, status) => void exits.push([container.name, status]),
    },
  });
  rt = await createRuntime({ images: [await helloImage()], plugins: [hooks] });
  const c = await rt.run('hello', { name: 'once', cmd: ['/bin/sh', '-c', 'echo $FROM_PLUGIN'] });
  await c.wait();
  let out = '';
  for await (const line of c.logs()) out += line;
  expect(out).toBe('hello');
  expect(exits).toEqual([['once', { exitCode: 0, signal: null }]]);
});
