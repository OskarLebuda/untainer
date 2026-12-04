import { isUntainerError, UntainerError } from '../core/errors.ts';
import type { ChunkedLayerOptions, ChunkHandle, ChunkStore } from '../types/chunks.ts';
import type { FetchFailure, LayerSource } from '../types/layer.ts';
import { defaultChunkCache } from './chunk-cache.ts';

const zeros = new Map<number, Uint8Array>();
/** Chunks being written to each store, by hash, until the write ends. */
const writes = new WeakMap<ChunkStore, Map<string, Uint8Array>>();

/**
 * Write a chunk to a store, best effort (a full or failing store does not fail a read), and keep
 * it in the writes in flight until the write ends.
 *
 * @param store - The store.
 * @param hash - The chunk's hash.
 * @param compressed - The compressed chunk.
 * @returns Nothing; the write goes on in the background.
 */
function keep(store: ChunkStore, hash: string, compressed: Uint8Array): void {
  let pending = writes.get(store);
  if (!pending) writes.set(store, (pending = new Map()));
  if (pending.has(hash)) return;
  pending.set(hash, compressed);
  void store
    .put(hash, compressed)
    .catch(() => {})
    .finally(() => pending.delete(hash));
}

/**
 * Serve a layer from its chunks, loading each chunk the first time a read touches it: from the
 * layer's boot bundle while it arrives, else from the store when it has the chunk, else from the
 * source (and then into the store). Every chunk is
 * checked against its hash after decompression, so a corrupted chunk is an error, never wrong
 * data; a corrupted copy in the store is fetched again from the source. Decompressed chunks go
 * through a cache shared with other layers.
 *
 * @param options - The layer, its index, the source, the decoder, and optionally a store and a
 *   cache.
 * @returns A layer source of the layer's size.
 */
export function chunkedLayer(options: ChunkedLayerOptions): LayerSource {
  const { layer, index, source, decoder, store, boot } = options;
  const cache = options.cache ?? defaultChunkCache();
  const removed = new Set(layer.removed ?? []);
  // the removed chunks reads asked for, for a container to say what it could not read
  const missed = new Set<number>();
  // chunks that could not be fetched, for a container to say what it could not read and why
  const failures: FetchFailure[] = [];
  const failed = new Set<number>();

  /**
   * Hold chunk `i`, from the cache or loaded.
   *
   * @param i - Chunk number.
   * @returns The chunk, held until released.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when its content does not match its hash, `ERR_SLIM`
   *   when `--slim` removed it.
   */
  async function chunk(i: number): Promise<ChunkHandle> {
    const size = Math.min(index.chunkSize, layer.size - i * index.chunkSize);
    const hash = index.chunks[i];
    if (removed.has(i)) {
      missed.add(i);
      throw Object.assign(
        new UntainerError(
          'ERR_SLIM',
          `chunk ${i} of layer ${layer.digest} (bytes ${i * index.chunkSize} on) was removed by --slim`,
        ),
        { chunkOffset: i * index.chunkSize },
      );
    }
    if (!hash) {
      let zero = zeros.get(size);
      if (!zero) zeros.set(size, (zero = new Uint8Array(size)));
      return { data: zero, release: () => {} };
    }
    return cache
      .acquire(hash, size, (out) => load(hash, size, out))
      .catch((error: unknown) => {
        if (isUntainerError(error, 'ERR_FETCH') && !failed.has(i)) {
          failed.add(i);
          const { url, status } = error as { url?: string; status?: number };
          failures.push({
            range: [i * index.chunkSize, i * index.chunkSize + size],
            ...(url ? { url } : {}),
            ...(status ? { status } : {}),
            message: error.message,
          });
        }
        throw error;
      });
  }

  /**
   * Load one chunk into `out`: from the store, or from the source.
   *
   * @param hash - The chunk's hash.
   * @param size - Its uncompressed size.
   * @param out - Where to write it.
   * @returns The view that holds it.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when the source's copy is corrupted too.
   */
  async function load(hash: string, size: number, out: Uint8Array): Promise<Uint8Array> {
    // a chunk on its way into the store is read from there, not fetched again; a copy, since the
    // decoder may take the buffer it is given
    const writing = store && writes.get(store)?.get(hash);
    if (writing) {
      cache.stats.pendingChunks++;
      return (await decode(writing.slice(), hash, size, out)).data;
    }
    // the boot bundle, while its parts arrive (it puts what it delivers into the store too)
    const bundled = await boot?.lookup(hash);
    if (bundled) {
      cache.stats.bootChunks++;
      cache.stats.bootBytes += bundled.length;
      try {
        return (await decode(bundled.slice(), hash, size, out)).data;
      } catch (error) {
        if ((error as UntainerError).code !== 'ERR_CHUNK_HASH') throw error;
        out = (error as { out?: Uint8Array }).out ?? out;
      }
    }
    const stored = await store?.get(hash).catch(() => undefined);
    if (stored) {
      cache.stats.storeChunks++;
      cache.stats.storeBytes += stored.length;
      try {
        return (await decode(stored, hash, size, out)).data;
      } catch (error) {
        if ((error as UntainerError).code !== 'ERR_CHUNK_HASH') throw error;
        // the store's copy is damaged: fetch the chunk again
        out = (error as { out?: Uint8Array }).out ?? out;
      }
    }
    const fetched = await source.fetchChunk(layer, hash);
    cache.stats.sourceChunks++;
    cache.stats.sourceBytes += fetched.length;
    const { data, compressed } = await decode(fetched, hash, size, out);
    if (store) keep(store, hash, compressed);
    return data;
  }

  /**
   * Decompress and verify one chunk.
   *
   * @param compressed - The compressed chunk.
   * @param hash - The expected hash.
   * @param size - The expected size.
   * @param out - Where to write.
   * @returns The chunk and the compressed bytes (both possibly in new buffers).
   * @throws {UntainerError} `ERR_CHUNK_HASH` on a mismatch of content or size.
   */
  async function decode(
    compressed: Uint8Array,
    hash: string,
    size: number,
    out: Uint8Array,
  ): Promise<{ data: Uint8Array; compressed: Uint8Array }> {
    const started = performance.now();
    const r = await decoder.decode(compressed, hash, out);
    cache.stats.decoded++;
    cache.stats.decodeMs += performance.now() - started;
    if (r.written !== size) {
      throw Object.assign(
        new UntainerError(
          'ERR_CHUNK_HASH',
          `chunk ${hash} of layer ${layer.digest} has ${r.written} bytes, not ${size}`,
        ),
        { out: r.out },
      );
    }
    return { data: r.out.subarray(0, size), compressed: r.compressed };
  }

  return {
    size: layer.size,
    removedReads: () => [...missed],
    fetchFailures: () => failures.slice(),
    async read(offset, length) {
      const end = Math.min(offset + length, layer.size);
      if (end <= offset) return new Uint8Array(0);
      const first = Math.floor(offset / index.chunkSize);
      const last = Math.floor((end - 1) / index.chunkSize);
      const held = await Promise.allSettled(
        Array.from({ length: last - first + 1 }, (_, k) => chunk(first + k)),
      );
      const parts = held.flatMap((h) => (h.status === 'fulfilled' ? [h.value] : []));
      try {
        const failed = held.find((h) => h.status === 'rejected');
        if (failed) throw (failed as PromiseRejectedResult).reason;
        if (parts.length === 1) {
          // a view: the cache reuses the buffer only after this macrotask, and the 9p server
          // copies a read's bytes as soon as it gets them
          const base = first * index.chunkSize;
          return parts[0]!.data.subarray(offset - base, end - base);
        }
        const out = new Uint8Array(end - offset);
        for (const [k, part] of parts.entries()) {
          const base = (first + k) * index.chunkSize;
          const from = Math.max(offset, base);
          const to = Math.min(end, base + part.data.length);
          out.set(part.data.subarray(from - base, to - base), from - offset);
        }
        return out;
      } finally {
        for (const part of parts) part.release();
      }
    },
  };
}
