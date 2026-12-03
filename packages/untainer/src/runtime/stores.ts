import type { ChunkStore } from '../types/chunks.ts';

/**
 * A chunk store in memory: compressed chunks and layer indexes, least recently used first out
 * once `maxBytes` is reached. Lost when the process or the page ends.
 *
 * @param options - `maxBytes`: the bound (default 256 MiB).
 * @returns The store.
 * @example
 * const image = await loadImage('https://cdn.example/app/', { store: memoryStore() });
 */
export function memoryStore(options: { maxBytes?: number } = {}): ChunkStore {
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const items = new Map<string, Uint8Array>();
  let bytes = 0;
  return {
    async get(key) {
      const data = items.get(key);
      if (!data) return undefined;
      items.delete(key);
      items.set(key, data);
      return data.slice();
    },
    async put(key, data) {
      if (items.has(key) || data.length > maxBytes) return;
      items.set(key, data.slice());
      bytes += data.length;
      for (const [k, v] of items) {
        if (bytes <= maxBytes) break;
        items.delete(k);
        bytes -= v.length;
      }
    },
    async has(key) {
      return items.has(key);
    },
  };
}
