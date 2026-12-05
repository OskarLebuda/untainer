// A ChunkStore of your own: chunks kept in a Map, with counters of what it served and kept. Any
// object with get, put and has is a store: a database, a shared disk, an S3 bucket.
import { definePlugin, type ChunkStore } from 'untainer/kit';

/**
 * A store in memory that counts its work, as a plugin.
 *
 * @returns The plugin, and the counters: `gets` asked, `hits` it had, `puts` it kept.
 */
export function countingStore() {
  const items = new Map<string, Uint8Array>();
  const counts = { gets: 0, hits: 0, puts: 0 };
  const store: ChunkStore = {
    async get(key) {
      counts.gets++;
      const data = items.get(key);
      if (data) counts.hits++;
      return data?.slice();
    },
    async put(key, data) {
      if (items.has(key)) return;
      counts.puts++;
      items.set(key, data.slice());
    },
    async has(key) {
      return items.has(key);
    },
  };
  return { plugin: definePlugin({ name: 'counting-store', store }), counts };
}
