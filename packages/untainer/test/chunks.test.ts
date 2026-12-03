import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, test } from 'vite-plus/test';
import { packLayer } from '../src/build/pack.ts';
import { chunkedLayer } from '../src/runtime/chunked.ts';
import type { ChunkSource } from '../src/types/chunks.ts';
import type { LayerIndex } from '../src/types/pack.ts';

const CHUNK = 4096;

/**
 * Pack a layer of random data with a zero region in the middle and an odd-sized tail.
 *
 * @returns The original bytes, the image directory, the index and the layer reference.
 */
async function packed() {
  const bytes = new Uint8Array(randomBytes(CHUNK * 10 + 1234));
  bytes.fill(0, CHUNK * 3, CHUNK * 6);
  const dir = mkdtempSync(join(tmpdir(), 'untainer-pack-'));
  writeFileSync(join(dir, 'layer.erofs'), bytes);
  const result = await packLayer(join(dir, 'layer.erofs'), join(dir, 'image'), CHUNK);
  const index = JSON.parse(
    readFileSync(join(dir, 'image', 'layers', `${result.digest.slice(7)}.json`), 'utf8'),
  ) as LayerIndex;
  const layer = { digest: result.digest, role: 'app' as const, size: result.size };
  return { bytes, dir: join(dir, 'image'), index, layer, result };
}

/**
 * A chunk source over an image directory that counts what it serves.
 *
 * @param dir - The image directory.
 * @returns The source and the list of hashes it served.
 */
function directorySource(dir: string): { source: ChunkSource; served: string[] } {
  const served: string[] = [];
  return {
    served,
    source: {
      fetchChunk: async (_layer, hash) => {
        served.push(hash);
        return new Uint8Array(readFileSync(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`)));
      },
    },
  };
}

describe('packing and reading chunks', () => {
  test('packLayer writes one compressed file per non-zero chunk and an index', async () => {
    const { index, dir, result } = await packed();
    expect(index.chunkSize).toBe(CHUNK);
    expect(index.chunks).toHaveLength(11);
    expect(index.chunks.slice(3, 6)).toEqual([null, null, null]);
    expect(result.chunks).toBe(8);
    const files = readdirSync(join(dir, 'chunks'), { recursive: true }).filter((f) =>
      String(f).endsWith('.zst'),
    );
    expect(files).toHaveLength(8);
  });

  test('chunkedLayer reads any range, fetching each chunk once', async () => {
    const { bytes, dir, index, layer } = await packed();
    const { source, served } = directorySource(dir);
    const src = chunkedLayer({
      layer,
      index,
      source,
      decompress: (b) => new Uint8Array(zstdDecompressSync(b)),
    });
    expect(src.size).toBe(bytes.length);
    for (const [offset, length] of [
      [0, 10],
      [CHUNK - 5, 10],
      [CHUNK * 2, CHUNK * 5],
      [bytes.length - 100, 500],
      [0, bytes.length],
    ] as const) {
      expect(await src.read(offset, length)).toEqual(
        bytes.subarray(offset, Math.min(offset + length, bytes.length)),
      );
    }
    expect(served.toSorted()).toEqual(
      index.chunks.filter((h): h is string => h !== null).toSorted(),
    );
  });

  test('concurrent reads of one chunk share one fetch', async () => {
    const { dir, index, layer } = await packed();
    const { source, served } = directorySource(dir);
    const src = chunkedLayer({
      layer,
      index,
      source,
      decompress: (b) => new Uint8Array(zstdDecompressSync(b)),
    });
    await Promise.all([src.read(0, 100), src.read(200, 100), src.read(4000, 50)]);
    expect(served).toHaveLength(1);
  });

  test('a corrupted chunk is ERR_CHUNK_HASH, never wrong data', async () => {
    const { dir, index, layer } = await packed();
    const { source } = directorySource(dir);
    const src = chunkedLayer({
      layer,
      index,
      source,
      decompress: (b) => {
        const data = new Uint8Array(zstdDecompressSync(b));
        data[0] ^= 1;
        return data;
      },
    });
    await expect(src.read(0, 10)).rejects.toThrow(
      expect.objectContaining({ code: 'ERR_CHUNK_HASH' }),
    );
  });

  test('packing twice gives the same chunks and index', async () => {
    const a = await packed();
    const dir = mkdtempSync(join(tmpdir(), 'untainer-pack-'));
    writeFileSync(join(dir, 'layer.erofs'), a.bytes);
    const again = await packLayer(join(dir, 'layer.erofs'), join(dir, 'image'), CHUNK);
    expect(again.digest).toBe(a.result.digest);
    expect(
      readFileSync(join(dir, 'image', 'layers', `${again.digest.slice(7)}.json`), 'utf8'),
    ).toBe(readFileSync(join(a.dir, 'layers', `${a.result.digest.slice(7)}.json`), 'utf8'));
  });
});
