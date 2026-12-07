import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { packLayer } from '../src/build/pack.ts';
import { createChunkCache, dirStore, loadImage, memoryStore } from '../src/node.ts';

const CHUNK = 4096;
let dir: string;
let bytes: Uint8Array;
/** The test image's snapshot, uncompressed (any bytes: nothing resumes it here). */
let snapshot: Uint8Array;
let server: Server;
let base: string;
const requests: string[] = [];
/** When each request came and each answer ended, by URL, with its range: for the order of things. */
const timeline: Array<{ url: string; range?: string; at: number; done?: number }> = [];
/** Milliseconds the server waits before answering a URL that ends with the key. */
const delays = new Map<string, number>();
/** Serve byte ranges (a server that does not answers a range with the whole file). */
let ranges = false;
/** Refuse a request with a range (400), as a host or a browser that does not take one. */
let refuseRanges = false;

beforeAll(async () => {
  const work = mkdtempSync(join(tmpdir(), 'untainer-stores-'));
  bytes = new Uint8Array(randomBytes(CHUNK * 20 + 100));
  bytes.fill(0, CHUNK * 4, CHUNK * 6);
  writeFileSync(join(work, 'layer.erofs'), bytes);
  dir = join(work, 'image');
  const packed = await packLayer(join(work, 'layer.erofs'), dir, CHUNK);
  snapshot = new Uint8Array(randomBytes(300_000));
  const file = zstdCompressSync(snapshot);
  writeFileSync(join(dir, 'snapshot.zst'), file);
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      name: 'stores',
      arch: 'aarch64',
      layers: [{ digest: packed.digest, role: 'app', size: packed.size }],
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
      snapshot: {
        file: 'snapshot.zst',
        bytes: file.length,
        size: snapshot.length,
        sha256: createHash('sha256').update(snapshot).digest('hex'),
        fingerprint: 'test',
        memory64: false,
        memoryMiB: 256,
        guest: '0'.repeat(64),
        mounts: ['/run/unc/img/0'],
        container: {
          id: 'c1',
          name: 'stores',
          argv: ['/bin/true'],
          workdir: '/',
          user: '0:0',
          ports: [],
          oomTag: 1,
        },
        // chunk 4 is zeros (no hash, nothing to fetch)
        chunks: [[2, 4, 7]],
      },
    }),
  );
  server = createServer(async (req, res) => {
    requests.push(req.url!);
    const entry: (typeof timeline)[number] = {
      url: req.url!,
      range: req.headers.range,
      at: Date.now(),
    };
    timeline.push(entry);
    res.on('finish', () => (entry.done = Date.now()));
    const path = join(dir, decodeURIComponent(req.url!.slice('/image/'.length)));
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (refuseRanges && req.headers.range) {
      res.writeHead(400).end();
      return;
    }
    const delay = [...delays].find(([key]) => req.url!.endsWith(key))?.[1];
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const range = ranges && /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (range) {
      const size = statSync(path).size;
      const end = Math.min(Number(range[2]), size - 1);
      res.writeHead(206, { 'content-range': `bytes ${range[1]}-${end}/${size}` });
      res.end(readFileSync(path).subarray(Number(range[1]), end + 1));
      return;
    }
    res.writeHead(200);
    createReadStream(path).pipe(res);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/image/`;
});

afterAll(() => {
  server?.close();
});

/**
 * Read the whole layer of an image in reads of 1000 bytes, as a guest would.
 *
 * @param image - The image.
 * @param image.layers - Its layer sources.
 * @returns The bytes read.
 */
async function readAll(image: {
  layers: readonly { size: number; read(o: number, n: number): Promise<Uint8Array> }[];
}): Promise<Uint8Array> {
  const layer = image.layers[0]!;
  const out = new Uint8Array(layer.size);
  for (let o = 0; o < layer.size; o += 1000) out.set(await layer.read(o, 1000), o);
  return out;
}

describe('chunk cache', () => {
  test('stays within its bound and reuses buffers instead of allocating', async () => {
    const cache = createChunkCache({ maxBytes: 2 * CHUNK });
    const image = await loadImage(dir, { cache });
    for (let i = 0; i < 3; i++) {
      expect(await readAll(image)).toEqual(bytes);
      await new Promise((r) => setTimeout(r, 1));
    }
    // 19 chunks with data, read three times: each pass decodes them again, into reused buffers
    expect(cache.stats.decoded).toBeGreaterThanOrEqual(3 * 19);
    expect(cache.stats.allocated).toBeLessThanOrEqual(2 + 19);
    expect(cache.stats.allocated).toBeLessThan(cache.stats.decoded);
  });

  test('keeps nothing with a bound of 0 and still reads correctly', async () => {
    const cache = createChunkCache({ maxBytes: 0 });
    const image = await loadImage(dir, { cache });
    expect(await readAll(image)).toEqual(bytes);
    expect(cache.stats.hits).toBe(0);
  });
});

describe('stores', () => {
  test('a second load over HTTP fetches only the manifest', async () => {
    const store = memoryStore();
    requests.length = 0;
    expect(await readAll(await loadImage(base, { store, cache: createChunkCache() }))).toEqual(
      bytes,
    );
    const first = requests.length;
    expect(first).toBeGreaterThan(2);
    requests.length = 0;
    expect(await readAll(await loadImage(base, { store, cache: createChunkCache() }))).toEqual(
      bytes,
    );
    expect(requests).toEqual(['/image/manifest.json']);
  });

  test('a directory store keeps chunks across loads', async () => {
    const store = dirStore(mkdtempSync(join(tmpdir(), 'untainer-dirstore-')));
    await readAll(await loadImage(base, { store, cache: createChunkCache() }));
    // puts are not awaited by reads: wait until every chunk is in the store
    const digest = (await loadImage(dir)).manifest.layers[0]!.digest.slice(7);
    const index = JSON.parse(readFileSync(join(dir, 'layers', `${digest}.json`), 'utf8')) as {
      chunks: (string | null)[];
    };
    const keys = [`index-${digest}`, ...index.chunks.filter((h): h is string => h !== null)];
    for (let i = 0; i < 200; i++) {
      if ((await Promise.all(keys.map((k) => store.has(k)))).every(Boolean)) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    requests.length = 0;
    expect(await readAll(await loadImage(base, { store, cache: createChunkCache() }))).toEqual(
      bytes,
    );
    expect(requests).toEqual(['/image/manifest.json']);
  });

  test('a damaged chunk in the store is fetched again, not used', async () => {
    const store = memoryStore();
    await readAll(await loadImage(base, { store, cache: createChunkCache() }));
    const index = JSON.parse(
      readFileSync(
        join(dir, 'layers', `${(await loadImage(dir)).manifest.layers[0]!.digest.slice(7)}.json`),
        'utf8',
      ),
    ) as { chunks: (string | null)[] };
    const hash = index.chunks[0]!;
    const good = (await store.get(hash))!;
    const bad = good.slice();
    bad[bad.length - 5]! ^= 0xff;
    // replace the stored copy with a damaged one
    const damaged = { ...store, get: async (key: string) => (key === hash ? bad : store.get(key)) };
    requests.length = 0;
    expect(
      await readAll(await loadImage(base, { store: damaged, cache: createChunkCache() })),
    ).toEqual(bytes);
    expect(requests).toContain(`/image/chunks/${hash.slice(0, 2)}/${hash}.zst`);
  });

  test('an empty or broken layer index in the store is fetched again', async () => {
    const store = memoryStore();
    await readAll(await loadImage(base, { store, cache: createChunkCache() }));
    const broken = {
      ...store,
      get: async (key: string) => (key.startsWith('index-') ? new Uint8Array(0) : store.get(key)),
    };
    requests.length = 0;
    const image = await loadImage(base, { store: broken, cache: createChunkCache() });
    expect(await readAll(image)).toEqual(bytes);
    expect(requests.some((p) => p.startsWith('/image/layers/'))).toBe(true);
  });

  test('a chunk the server does not have is ERR_FETCH', async () => {
    const image = await loadImage(base, {
      store: memoryStore(),
      cache: createChunkCache(),
      fetch: async (url, init) =>
        (url instanceof Request ? url.url : url.toString()).includes('/chunks/')
          ? new Response(null, { status: 404 })
          : fetch(url, init),
    });
    await expect(image.layers[0]!.read(0, 10)).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_FETCH' }),
    );
  });
});

describe('chunk cache under concurrent reads', () => {
  test('concurrent reads across chunks with room for one chunk return the right bytes', async () => {
    const cache = createChunkCache({ maxBytes: CHUNK });
    const image = await loadImage(dir, { cache });
    const layer = image.layers[0]!;
    for (let round = 0; round < 20; round++) {
      const reads = Array.from({ length: 16 }, (_, k) => {
        const offset = ((round * 7 + k * 3) % 18) * CHUNK + 100;
        return layer.read(offset, CHUNK * 2).then((b) => ({ offset, b: b.slice() }));
      });
      // Buffer.equals: a deep toEqual of every read takes seconds
      const wrong = (await Promise.all(reads)).filter(
        ({ offset, b }) => !Buffer.from(b).equals(bytes.subarray(offset, offset + b.length)),
      );
      expect(wrong.map((w) => w.offset)).toEqual([]);
      await new Promise((r) => setTimeout(r, 1));
    }
  });
});

describe('references', () => {
  test('a custom resolver points loadImage at a server', async () => {
    const image = await loadImage('local:stores', {
      store: memoryStore(),
      cache: createChunkCache(),
      resolvers: [
        {
          name: 'local',
          match: (ref) => ref.startsWith('local:'),
          resolve: async () => ({ baseUrl: base }),
        },
      ],
    });
    expect(image.manifest.name).toBe('stores');
    expect(await readAll(image)).toEqual(bytes);
  });
});

describe('writes to the store', () => {
  test('with no cache, every chunk is fetched exactly once while its write is in flight', async () => {
    const inner = memoryStore();
    // a store whose writes take a while, as OPFS and IndexedDB can
    const slow = {
      ...inner,
      put: async (key: string, data: Uint8Array) => {
        await new Promise((r) => setTimeout(r, 30));
        await inner.put(key, data);
      },
    };
    const cache = createChunkCache({ maxBytes: 0 });
    const image = await loadImage(base, { store: slow, cache });
    requests.length = 0;
    expect(await readAll(image)).toEqual(bytes);
    const chunkRequests = requests.filter((p) => p.includes('/chunks/'));
    expect(chunkRequests.length).toBe(new Set(chunkRequests).size);
    // 21 chunks, two of them zeros (never fetched)
    expect(chunkRequests.length).toBe(19);
    expect(cache.stats.pendingChunks).toBeGreaterThan(0);
  });
});

describe('a snapshot in the store', () => {
  /**
   * The store's key of the test image's snapshot.
   *
   * @returns `snapshot-<sha256>`.
   */
  const KEY = () => `snapshot-${createHash('sha256').update(snapshot).digest('hex')}`;

  /**
   * Wait until a store has a key: puts after a fetch are not awaited.
   *
   * @param store - The store.
   * @param key - The key.
   * @returns A promise that settles once the store has it.
   */
  async function stored(store: { has(key: string): Promise<boolean> }, key: string) {
    for (let i = 0; i < 200 && !(await store.has(key)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('is fetched once: a second load reads it from the store, checked', async () => {
    const store = memoryStore();
    const first = await loadImage(base, { store });
    expect(await first.snapshotStored!()).toBe(false);
    requests.length = 0;
    expect(await first.snapshot!()).toEqual(snapshot);
    expect(requests).toEqual(['/image/snapshot.zst']);
    await stored(store, KEY());
    requests.length = 0;
    const second = await loadImage(base, { store });
    expect(await second.snapshotStored!()).toBe(true);
    expect(await second.snapshot!({ fetch: false })).toEqual(snapshot);
    expect(requests).toEqual(['/image/manifest.json']);
  });

  test('a damaged copy is fetched again and replaced; without fetching it is an error', async () => {
    // a store whose put() replaces, as the plugins guide asks (memoryStore keeps the first copy)
    const items = new Map<string, Uint8Array>();
    const store = {
      get: async (key: string) => items.get(key)?.slice(),
      put: async (key: string, data: Uint8Array) => void items.set(key, data.slice()),
      has: async (key: string) => items.has(key),
    };
    const damaged = new Uint8Array(readFileSync(join(dir, 'snapshot.zst')));
    damaged[damaged.length - 8]! ^= 0xff;
    await store.put(KEY(), damaged);
    const image = await loadImage(base, { store });
    await expect(image.snapshot!({ fetch: false })).rejects.toMatchObject({
      code: 'ERR_CHUNK_HASH',
    });
    // the copy failed its check: fetched again although the store has the key
    expect(await image.fetchSnapshot!()).toBe(true);
    expect(await image.snapshot!({ fetch: false })).toEqual(snapshot);
  });

  test('fetchSnapshot stores the file as it came and the chunks a resume reads, once, and stops when aborted', async () => {
    const store = memoryStore();
    const image = await loadImage(base, { store });
    const aborted = new AbortController();
    aborted.abort();
    await expect(image.fetchSnapshot!(aborted.signal)).rejects.toThrow();
    expect(await store.has(KEY())).toBe(false);
    requests.length = 0;
    expect(await image.fetchSnapshot!()).toBe(true);
    expect(await image.fetchSnapshot!()).toBe(false);
    const digest = image.manifest.layers[0]!.digest.slice('sha256:'.length);
    const { chunks } = JSON.parse(readFileSync(join(dir, 'layers', `${digest}.json`), 'utf8')) as {
      chunks: (string | null)[];
    };
    expect(chunks[4]).toBeNull();
    expect(requests[0]).toBe('/image/snapshot.zst');
    expect(requests.slice(1).sort()).toEqual(
      [chunks[2]!, chunks[7]!].map((h) => `/image/chunks/${h.slice(0, 2)}/${h}.zst`).sort(),
    );
    for (const i of [2, 7]) expect(await store.has(chunks[i]!)).toBe(true);
    expect(await store.get(KEY())).toEqual(new Uint8Array(readFileSync(join(dir, 'snapshot.zst'))));
  });

  test('with a store that does not have it, fetch: false is an error', async () => {
    const image = await loadImage(base, { store: memoryStore() });
    await expect(image.snapshot!({ fetch: false })).rejects.toMatchObject({
      code: 'ERR_IMAGE_NOT_FOUND',
    });
  });

  test('an image in a directory has its snapshot at hand', async () => {
    const image = await loadImage(dir);
    expect(await image.snapshotStored!()).toBe(true);
    expect(await image.snapshot!()).toEqual(snapshot);
  });

  test("fetchSnapshot fetches the file in ranges, each once the reads' fetches are quiet", async () => {
    const store = memoryStore();
    const image = await loadImage(base, { store, cache: createChunkCache() });
    const digest = image.manifest.layers[0]!.digest.slice('sha256:'.length);
    const { chunks } = JSON.parse(readFileSync(join(dir, 'layers', `${digest}.json`), 'utf8')) as {
      chunks: (string | null)[];
    };
    // a read whose chunk takes 400 ms to come, under way when the background fetch starts
    const slow = chunks[10]!;
    ranges = true;
    delays.set(`${slow}.zst`, 400);
    timeline.length = 0;
    try {
      const reading = image.layers[0]!.read(10 * CHUNK, 100);
      await new Promise((r) => setTimeout(r, 50));
      expect(await image.fetchSnapshot!()).toBe(true);
      await reading;
    } finally {
      ranges = false;
      delays.clear();
    }
    const read = timeline.find((t) => t.url.endsWith(`${slow}.zst`))!;
    const pieces = timeline.filter((t) => t.url.endsWith('/snapshot.zst'));
    // 300,000 bytes or so compressed: two pieces of 256 KiB, the first after the read and a
    // quiet moment
    expect(pieces.map((p) => p.range)).toEqual([
      `bytes=0-${256 * 1024 - 1}`,
      `bytes=${256 * 1024}-${image.manifest.snapshot!.bytes - 1}`,
    ]);
    expect(pieces[0]!.at).toBeGreaterThanOrEqual(read.done! + 250);
    expect(await image.snapshot!({ fetch: false })).toEqual(snapshot);
  });

  test('fetchSnapshot asks for the whole file when the first range is refused', async () => {
    const store = memoryStore();
    const image = await loadImage(base, { store });
    refuseRanges = true;
    timeline.length = 0;
    try {
      expect(await image.fetchSnapshot!()).toBe(true);
    } finally {
      refuseRanges = false;
    }
    expect(timeline.filter((t) => t.url.endsWith('/snapshot.zst')).map((t) => t.range)).toEqual([
      'bytes=0-262143',
      undefined,
    ]);
    expect(await image.snapshot!({ fetch: false })).toEqual(snapshot);
  });
});
