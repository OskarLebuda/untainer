import { UntainerError } from '../core/errors.ts';
import type { ChunkedLayerOptions } from '../types/chunks.ts';
import type { LayerSource } from '../types/layer.ts';

/**
 * Serve a layer from its chunks, fetching each chunk the first time a read touches it. Every
 * chunk is checked against its hash after decompression, so a corrupted chunk is an error, never
 * wrong data. Concurrent reads of one chunk share one fetch; decompressed chunks are kept up to
 * `cacheBytes`, least recently used first out.
 *
 * @param options - The layer, its index, the chunk source, the decompressor and the cache size.
 * @returns A layer source of the layer's size.
 */
export function chunkedLayer(options: ChunkedLayerOptions): LayerSource {
  const { layer, index, source, decompress } = options;
  const limit = options.cacheBytes ?? 64 * 1024 * 1024;
  const cache = new Map<number, Promise<Uint8Array>>();
  let cached = 0;

  /**
   * The uncompressed bytes of chunk `i`, from the cache or fetched, decompressed and verified.
   *
   * @param i - Chunk number.
   * @returns The chunk's bytes.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when the content does not match its hash.
   */
  function chunk(i: number): Promise<Uint8Array> {
    const hit = cache.get(i);
    if (hit) {
      cache.delete(i);
      cache.set(i, hit);
      return hit;
    }
    const length = Math.min(index.chunkSize, layer.size - i * index.chunkSize);
    const hash = index.chunks[i];
    const load = hash ? fetchVerified(hash) : Promise.resolve(new Uint8Array(length));
    cache.set(i, load);
    cached += length;
    load.catch(() => {
      if (cache.get(i) === load) {
        cache.delete(i);
        cached -= length;
      }
    });
    for (const [key] of cache) {
      if (cached <= limit || key === i) break;
      cache.delete(key);
      cached -= Math.min(index.chunkSize, layer.size - key * index.chunkSize);
    }
    return load;
  }

  /**
   * Fetch, decompress and verify one chunk.
   *
   * @param hash - The chunk's hash.
   * @returns Its uncompressed bytes.
   * @throws {UntainerError} `ERR_CHUNK_HASH` on a mismatch.
   */
  async function fetchVerified(hash: string): Promise<Uint8Array> {
    const data = await decompress(await source.fetchChunk(layer, hash));
    const actual = await sha256(data);
    if (actual !== hash) {
      throw new UntainerError(
        'ERR_CHUNK_HASH',
        `chunk ${hash} of layer ${layer.digest} has hash ${actual}`,
      );
    }
    return data;
  }

  return {
    size: layer.size,
    async read(offset, length) {
      const end = Math.min(offset + length, layer.size);
      if (end <= offset) return new Uint8Array(0);
      const first = Math.floor(offset / index.chunkSize);
      const last = Math.floor((end - 1) / index.chunkSize);
      const parts = await Promise.all(
        Array.from({ length: last - first + 1 }, (_, k) => chunk(first + k)),
      );
      if (parts.length === 1) {
        const base = first * index.chunkSize;
        return parts[0]!.subarray(offset - base, end - base);
      }
      const out = new Uint8Array(end - offset);
      for (const [k, part] of parts.entries()) {
        const base = (first + k) * index.chunkSize;
        const from = Math.max(offset, base);
        const to = Math.min(end, base + part.length);
        out.set(part.subarray(from - base, to - base), from - offset);
      }
      return out;
    },
  };
}

/**
 * Hash bytes with SHA-256 through WebCrypto, which exists in Node and in browsers.
 *
 * @param data - Any bytes.
 * @returns The digest as hex.
 */
async function sha256(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}
