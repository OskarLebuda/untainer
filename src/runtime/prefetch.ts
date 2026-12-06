import type { BootChunks, ChunkSource, ChunkStore } from '../types/chunks.ts';
import type { LayerRef } from '../types/manifest.ts';

/** How many chunks are fetched at once: what a browser opens to one host over HTTP/1.1. */
const PREFETCH_CONCURRENCY = 6;

/**
 * Fetch chunks a start will read before it reads them (`layers[].prefetch`), a few at a time,
 * each unless the store has it already: chunks of a base that another image over it brought are
 * not fetched again. A chunk's bytes are kept until a read had them and the store has them, as
 * the boot bundle's are. A chunk that fails costs nothing but its prefetch: the read fetches it.
 *
 * @param layer - The layer.
 * @param hashes - The chunks to fetch, in the order wanted.
 * @param source - Fetches chunks.
 * @param store - Keeps them, and says which it has.
 * @returns The chunks, by hash, as they arrive.
 */
export function prefetchChunks(
  layer: LayerRef,
  hashes: readonly string[],
  source: ChunkSource,
  store?: ChunkStore,
): BootChunks {
  const entries = new Map<string, { promise: Promise<Uint8Array | undefined>; read: boolean }>();
  const queue = [...new Set(hashes)];
  let running = 0;
  const waiting: Array<() => void> = [];
  /**
   * Run one fetch when a slot is free.
   *
   * @param hash - The chunk.
   * @returns Its bytes, or undefined when the store has it or the fetch failed.
   */
  const fetchOne = async (hash: string): Promise<Uint8Array | undefined> => {
    if (await store?.has(hash).catch(() => false)) return undefined;
    if (running >= PREFETCH_CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
    running++;
    try {
      const data = await source.fetchChunk(layer, hash);
      void store
        ?.put(hash, data)
        .then(() => {
          const e = entries.get(hash);
          if (e?.read) entries.delete(hash);
        })
        .catch(() => {});
      return data;
    } catch {
      return undefined;
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
  for (const hash of queue) entries.set(hash, { promise: fetchOne(hash), read: false });
  return {
    async lookup(hash) {
      const e = entries.get(hash);
      if (!e) return undefined;
      const data = await e.promise;
      e.read = true;
      if (!store || !data) entries.delete(hash);
      return data;
    },
  };
}

/**
 * Ask two sources of early chunks in turn.
 *
 * @param first - Asked first (the boot bundle).
 * @param second - Asked when the first has nothing (the prefetch).
 * @returns Both as one, or the one there is.
 */
export function eitherChunks(first?: BootChunks, second?: BootChunks): BootChunks | undefined {
  if (!first || !second) return first ?? second;
  return {
    async lookup(hash) {
      return (await first.lookup(hash)) ?? second.lookup(hash);
    },
  };
}
