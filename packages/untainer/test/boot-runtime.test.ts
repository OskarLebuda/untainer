import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  cpSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { writeBootBundle } from '../src/build/boot.ts';
import { packLayer } from '../src/build/pack.ts';
import { createChunkCache, loadImage, memoryStore } from '../src/node.ts';
import type { LayerIndex } from '../src/types/pack.ts';

const CHUNK = 4096;
let bytes: Uint8Array;
let index: LayerIndex;
let parts = 0;
let server: Server;
let base: string;
let damaged = false;
const requests: string[] = [];

beforeAll(async () => {
  const work = mkdtempSync(join(tmpdir(), 'untainer-boot-'));
  bytes = new Uint8Array(randomBytes(CHUNK * 24));
  writeFileSync(join(work, 'layer.erofs'), bytes);
  const dir = join(work, 'image');
  const packed = await packLayer(join(work, 'layer.erofs'), dir, CHUNK);
  index = JSON.parse(
    readFileSync(join(dir, 'layers', `${packed.digest.slice(7)}.json`), 'utf8'),
  ) as LayerIndex;
  // the "start" reads chunks 10..14 then 2, in that order: the boot bundle, in parts of ~2 chunks
  const order = [10, 11, 12, 13, 14, 2].map((i) => index.chunks[i]!);
  const boot = await writeBootBundle(dir, order, 2 * CHUNK + 600);
  parts = boot!.parts.length;
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      name: 'boot',
      arch: 'aarch64',
      layers: [{ digest: packed.digest, role: 'app', size: packed.size, boot }],
      config: {
        entrypoint: [],
        cmd: ['/bin/true'],
        env: {},
        workdir: '/',
        user: '0:0',
        ports: [],
        volumes: [],
      },
      annotations: {},
    }),
  );
  cpSync(dir, join(work, 'served'), { recursive: true });
  server = createServer((req, res) => {
    requests.push(req.url!);
    const path = join(work, 'served', decodeURIComponent(req.url!.slice('/image/'.length)));
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (damaged && req.url!.includes('/boot/')) {
      const part = readFileSync(path);
      part[part.length - 3]! ^= 0xff;
      res.writeHead(200).end(part);
      return;
    }
    res.writeHead(200);
    createReadStream(path).pipe(res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/image/`;
});

afterAll(() => server?.close());

/**
 * Read chunks of the layer, as a guest's start would.
 *
 * @param layer - The layer.
 * @param layer.read - Reads bytes.
 * @param chunks - Chunk numbers, in order.
 * @returns A promise that settles once each read matched the layer's bytes.
 */
async function readChunks(
  layer: { read(o: number, n: number): Promise<Uint8Array> },
  chunks: number[],
) {
  for (const i of chunks) {
    const got = Buffer.from(await layer.read(i * CHUNK, CHUNK));
    expect(got.equals(bytes.subarray(i * CHUNK, (i + 1) * CHUNK))).toBe(true);
  }
}

describe('boot bundles', () => {
  test('a cold start takes its chunks from the parts, and fetches only the rest one by one', async () => {
    requests.length = 0;
    damaged = false;
    const cache = createChunkCache();
    const image = await loadImage(base, { store: memoryStore(), cache });
    await readChunks(image.layers[0]!, [10, 11, 12, 13, 14, 2, 20]);
    const chunkRequests = requests.filter((u) => u.includes('/chunks/'));
    const partRequests = requests.filter((u) => u.includes('/boot/'));
    // six chunks in parts of two: three parts, each fetched once
    expect(parts).toBe(3);
    expect(partRequests.length).toBe(parts);
    // only chunk 20 was not in the bundle
    expect(chunkRequests).toEqual([
      `/image/chunks/${index.chunks[20]!.slice(0, 2)}/${index.chunks[20]}.zst`,
    ]);
    expect(cache.stats.bootChunks).toBe(6);
  });

  test('a warm start in the same store fetches no part again', async () => {
    damaged = false;
    const store = memoryStore();
    await readChunks(
      (await loadImage(base, { store, cache: createChunkCache() })).layers[0]!,
      [10, 11, 12, 13, 14, 2],
    );
    // writes to the store finish in the background
    await new Promise((r) => setTimeout(r, 50));
    requests.length = 0;
    await readChunks(
      (await loadImage(base, { store, cache: createChunkCache() })).layers[0]!,
      [10, 11, 12, 13, 14, 2],
    );
    expect(requests).toEqual(['/image/manifest.json']);
  });

  test('a damaged part costs its chunks, which are fetched one by one and are right', async () => {
    damaged = true;
    requests.length = 0;
    await readChunks(
      (await loadImage(base, { store: memoryStore(), cache: createChunkCache() })).layers[0]!,
      [10, 11, 12, 13, 14, 2],
    );
    expect(requests.filter((u) => u.includes('/chunks/')).length).toBeGreaterThan(0);
    damaged = false;
  });
});
