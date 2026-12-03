import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, test } from 'vite-plus/test';
import { packLayer } from '../src/build/pack.ts';
import { chunkedLayer } from '../src/runtime/chunked.ts';
import { createChunkCache } from '../src/runtime/chunk-cache.ts';
import type { ChunkDecoder, ChunkSource } from '../src/types/chunks.ts';
import { UntainerError } from '../src/core/errors.ts';
import type { LayerIndex } from '../src/types/pack.ts';

const CHUNK = 4096;

/**
 * A decoder like the Node entry's, with a hook that can damage the decompressed bytes.
 *
 * @param damage - Changes the bytes before they are checked.
 * @returns The decoder.
 */
function decoder(damage?: (data: Uint8Array) => void): ChunkDecoder {
  return {
    /**
     * Decompress, optionally damage, check.
     *
     * @param compressed - The chunk.
     * @param hash - Its hash.
     * @param out - Where to write.
     * @returns The result.
     * @throws {UntainerError} `ERR_CHUNK_HASH` on a mismatch.
     */
    async decode(compressed, hash, out) {
      const data = new Uint8Array(zstdDecompressSync(compressed));
      damage?.(data);
      if (createHash('sha256').update(data).digest('hex') !== hash) {
        throw new UntainerError('ERR_CHUNK_HASH', `chunk ${hash} does not match`);
      }
      out.set(data);
      return { out, written: data.length, compressed };
    },
  };
}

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
      decoder: decoder(),
      cache: createChunkCache(),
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
      decoder: decoder(),
      cache: createChunkCache(),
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
      decoder: decoder((data) => (data[0] ^= 1)),
      cache: createChunkCache(),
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

describe('zstd level', () => {
  test('a higher level gives chunks that decode to the same bytes', async () => {
    const bytes = new Uint8Array(CHUNK * 4);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 251;
    const work = mkdtempSync(join(tmpdir(), 'untainer-level-'));
    writeFileSync(join(work, 'layer.erofs'), bytes);
    const fast = await packLayer(join(work, 'layer.erofs'), join(work, 'fast'), CHUNK, 3);
    const small = await packLayer(join(work, 'layer.erofs'), join(work, 'small'), CHUNK, 19);
    expect(small.digest).toBe(fast.digest);
    const index = JSON.parse(
      readFileSync(join(work, 'small', 'layers', `${small.digest.slice(7)}.json`), 'utf8'),
    ) as LayerIndex;
    const src = chunkedLayer({
      layer: { digest: small.digest, role: 'app', size: small.size },
      index,
      source: directorySource(join(work, 'small')).source,
      decoder: decoder(),
      cache: createChunkCache(),
    });
    expect(await src.read(0, bytes.length)).toEqual(bytes);
  });
});
