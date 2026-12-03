import { readBootPart } from '../core/boot.ts';
import type { BootChunks, ChunkSource, ChunkStore } from '../types/chunks.ts';
import type { LayerRef } from '../types/manifest.ts';

/** One chunk a part announced. */
interface BootEntry {
  /** Its bytes once they arrived, or undefined when its part failed or it was let go. */
  promise: Promise<Uint8Array | undefined>;
  settle: (data?: Uint8Array) => void;
  /** A read had it. */
  read: boolean;
  /** The store has it. */
  stored: boolean;
}

/**
 * Fetch a layer's boot bundle: every part at once, in read order, each read as it streams in.
 * A chunk is available as soon as its bytes have arrived. Its bytes are let go once a read had
 * them and the store has them (a later read finds them there); without a store, once read. A
 * part fully stored before is not fetched. A part that fails costs nothing but its chunks, which
 * are then fetched one by one.
 *
 * @param layer - The layer, with its `boot`.
 * @param source - Fetches the parts.
 * @param store - Keeps the chunks and which parts are complete.
 * @returns The chunks, by hash.
 */
export function fetchBoot(layer: LayerRef, source: ChunkSource, store?: ChunkStore): BootChunks {
  const parts = layer.boot?.parts ?? [];
  const chunks = new Map<string, BootEntry>();
  const released: BootEntry = {
    promise: Promise.resolve(undefined),
    settle: () => {},
    read: true,
    stored: true,
  };

  /**
   * The entry of a chunk a part announced, made on first use.
   *
   * @param hash - The chunk's hash.
   * @returns Its entry.
   */
  const entry = (hash: string): BootEntry => {
    let e = chunks.get(hash);
    if (!e) {
      let settle!: (data?: Uint8Array) => void;
      const promise = new Promise<Uint8Array | undefined>((resolve) => (settle = resolve));
      e = { promise, settle, read: false, stored: false };
      chunks.set(hash, e);
    }
    return e;
  };

  /**
   * Let go of a chunk's bytes when nothing needs them here any more.
   *
   * @param hash - The chunk's hash.
   * @returns Nothing.
   */
  const release = (hash: string): void => {
    const e = chunks.get(hash);
    if (e && e !== released && e.read && (e.stored || !store)) chunks.set(hash, released);
  };

  /**
   * Fetch and read one part.
   *
   * @param hash - The part's hash.
   * @param announced - Called once its header has arrived, or it failed or was skipped.
   * @returns A promise that settles once the part is read or failed.
   */
  const fetchPart = async (hash: string, announced: () => void): Promise<void> => {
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
        const e = entry(event.hash);
        e.settle(event.data);
        void store
          ?.put(event.hash, event.data)
          .then(() => {
            e.stored = true;
            release(event.hash);
          })
          .catch(() => {});
      }
      void store?.put(`boot-${hash}`, new Uint8Array([1])).catch(() => {});
    } catch {
      // the chunks it did not deliver are fetched one by one
    } finally {
      announced();
      for (const h of mine) chunks.get(h)?.settle(undefined);
    }
  };

  const allAnnounced = Promise.all(
    parts.map((part) => {
      let done!: () => void;
      const announced = new Promise<void>((resolve) => (done = resolve));
      void fetchPart(part.hash, done);
      return announced;
    }),
  );

  return {
    async lookup(hash) {
      if (!chunks.has(hash)) await allAnnounced;
      const e = chunks.get(hash);
      if (!e) return undefined;
      const data = await e.promise;
      e.read = true;
      release(hash);
      return data;
    },
  };
}
