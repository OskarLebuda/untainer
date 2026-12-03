import { readBootPart } from '../core/boot.ts';
import type { BootChunks, ChunkSource, ChunkStore } from '../types/chunks.ts';
import type { LayerRef } from '../types/manifest.ts';

/**
 * Fetch a layer's boot bundle: every part at once, in read order, each read as it streams in.
 * A chunk is available as soon as its bytes have arrived, and is kept in the store; a part
 * whose chunks are all in the store already (a part fully stored before) is not fetched.
 * A part that fails costs nothing but its chunks, which are then fetched one by one.
 *
 * @param layer - The layer, with its `boot`.
 * @param source - Fetches the parts.
 * @param store - Keeps the chunks and which parts are complete.
 * @returns The chunks, by hash.
 */
export function fetchBoot(layer: LayerRef, source: ChunkSource, store?: ChunkStore): BootChunks {
  const parts = layer.boot?.parts ?? [];
  // each chunk a part announced, and its bytes once they arrive
  const chunks = new Map<
    string,
    { promise: Promise<Uint8Array | undefined>; settle: (d?: Uint8Array) => void }
  >();
  /**
   * The entry of a chunk, made when first asked for or announced.
   *
   * @param hash - The chunk's hash.
   * @returns Its entry.
   */
  const entry = (hash: string) => {
    let e = chunks.get(hash);
    if (!e) {
      let settle!: (d?: Uint8Array) => void;
      const promise = new Promise<Uint8Array | undefined>((resolve) => (settle = resolve));
      e = { promise, settle };
      chunks.set(hash, e);
    }
    return e;
  };
  /**
   * Fetch and read one part.
   *
   * @param hash - The part's hash.
   * @param announced - Called once its header has arrived, or it failed or was skipped.
   * @returns A promise that settles once the part is read or failed.
   */
  const fetchPart = async (hash: string, announced: () => void) => {
    const mine: string[] = [];
    try {
      if (await store?.has(`boot-${hash}`).catch(() => false)) return;
      const stream = await source.fetchBootPart!(layer, hash);
      for await (const event of readBootPart(stream as AsyncIterable<Uint8Array>)) {
        if (event.type === 'header') {
          for (const h of event.hashes) {
            entry(h);
            mine.push(h);
          }
          announced();
          continue;
        }
        entry(event.hash).settle(event.data);
        void store?.put(event.hash, event.data).catch(() => {});
      }
      void store?.put(`boot-${hash}`, new Uint8Array([1])).catch(() => {});
    } catch {
      // the chunks it did not deliver are fetched one by one
    } finally {
      announced();
      for (const h of mine) chunks.get(h)!.settle(undefined);
    }
  };
  const headers = parts.map((part) => {
    let done!: () => void;
    const announced = new Promise<void>((resolve) => (done = resolve));
    void fetchPart(part.hash, done);
    return announced;
  });
  const allAnnounced = Promise.all(headers);
  return {
    async lookup(hash) {
      if (!chunks.has(hash)) await allAnnounced;
      return chunks.get(hash)?.promise;
    },
  };
}
