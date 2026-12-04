import { describe, expect, test } from 'vite-plus/test';
import { eitherChunks, prefetchChunks } from '../src/runtime/prefetch.ts';
import type { ChunkSource, ChunkStore } from '../src/types/chunks.ts';
import type { LayerRef } from '../src/types/manifest.ts';

const layer: LayerRef = { digest: `sha256:${'a'.repeat(64)}`, role: 'base', size: 1 };

/**
 * A store in memory.
 *
 * @param held - Keys it has from the start.
 * @returns The store and what was put into it.
 */
function memoryStore(held: string[] = []) {
  const data = new Map<string, Uint8Array>(held.map((k) => [k, new Uint8Array([1])]));
  const put: string[] = [];
  const store: ChunkStore = {
    has: async (key) => data.has(key),
    get: async (key) => data.get(key),
    put: async (key, value) => {
      put.push(key);
      data.set(key, value);
    },
  };
  return { store, put };
}

describe('prefetch of listed chunks', () => {
  test('fetches what the store lacks, at most 6 at once, and hands it to reads', async () => {
    const hashes = Array.from({ length: 20 }, (_, i) => `h${i}`);
    let running = 0;
    let most = 0;
    const asked: string[] = [];
    const source: ChunkSource = {
      fetchChunk: async (_layer, hash) => {
        asked.push(hash);
        running++;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return new TextEncoder().encode(hash);
      },
    };
    const { store, put } = memoryStore(['h0', 'h1']);
    const chunks = prefetchChunks(layer, hashes, source, store);
    expect(new TextDecoder().decode(await chunks.lookup('h7'))).toBe('h7');
    // what the store had is not fetched: the read finds it there
    expect(await chunks.lookup('h0')).toBeUndefined();
    expect(await chunks.lookup('not listed')).toBeUndefined();
    for (const h of hashes.slice(2)) await chunks.lookup(h);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked.sort()).toEqual(hashes.slice(2).sort());
    expect(most).toBeLessThanOrEqual(6);
    expect(put.sort()).toEqual(hashes.slice(2).sort());
  });

  test('a chunk that fails costs only its prefetch', async () => {
    const source: ChunkSource = {
      fetchChunk: async () => {
        throw new Error('offline');
      },
    };
    const chunks = prefetchChunks(layer, ['x'], source);
    expect(await chunks.lookup('x')).toBeUndefined();
  });

  test('the boot bundle is asked first, the prefetch after it', async () => {
    const boot = { lookup: async (h: string) => (h === 'b' ? new Uint8Array([2]) : undefined) };
    const pre = { lookup: async (h: string) => (h === 'p' ? new Uint8Array([3]) : undefined) };
    const both = eitherChunks(boot, pre)!;
    expect(await both.lookup('b')).toEqual(new Uint8Array([2]));
    expect(await both.lookup('p')).toEqual(new Uint8Array([3]));
    expect(eitherChunks(undefined, pre)).toBe(pre);
  });
});
