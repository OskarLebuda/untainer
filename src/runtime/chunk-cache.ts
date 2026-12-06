import type {
  ChunkCache,
  ChunkCacheEntry as Entry,
  ChunkCacheOptions,
  ChunkCacheStats,
  ChunkHandle,
} from '../types/chunks.ts';

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

let shared: ChunkCache | undefined;

/**
 * The cache every image and layer uses when it is given none, created on first use with the
 * default bound (16 MiB).
 *
 * @returns The shared cache.
 */
export function defaultChunkCache(): ChunkCache {
  shared ??= createChunkCache();
  return shared;
}

/**
 * Create a cache of decompressed chunks: a small LRU bounded in bytes over a pool of reusable
 * buffers, so that decompressing a chunk does not allocate a new buffer each time.
 *
 * @param options - `maxBytes`: the bound (default 16 MiB; 0 keeps no chunk).
 * @returns The cache.
 * @example
 * const cache = createChunkCache({ maxBytes: 8 * 1024 * 1024 });
 * const image = await loadImage('https://cdn.example/app/', { cache });
 */
export function createChunkCache(options: ChunkCacheOptions = {}): ChunkCache {
  return new LruChunkCache(options.maxBytes ?? DEFAULT_MAX_BYTES);
}

/** The cache behind `createChunkCache()`. */
class LruChunkCache implements ChunkCache {
  readonly maxBytes: number;
  readonly stats: ChunkCacheStats = {
    hits: 0,
    decoded: 0,
    decodeMs: 0,
    pendingChunks: 0,
    bootChunks: 0,
    bootBytes: 0,
    storeChunks: 0,
    storeBytes: 0,
    sourceChunks: 0,
    sourceBytes: 0,
    allocated: 0,
  };
  /** Cached chunks in LRU order, oldest first. */
  readonly #lru = new Map<string, Entry>();
  readonly #loading = new Map<string, Promise<Entry>>();
  /** Callers waiting for a load, by key: the entry they will hold is pinned from the start. */
  readonly #waiting = new Map<string, number>();
  /** Buffers in the quarantine or the pool, so that none is returned twice. */
  readonly #pooled = new WeakSet<ArrayBuffer>();
  #bytes = 0;
  /** Free buffers by byte length. */
  readonly #free = new Map<number, ArrayBuffer[]>();
  /** Buffers released in this macrotask: a caller may still copy from a view of them. */
  #quarantine: ArrayBuffer[] = [];
  #flushing = false;

  /**
   * Create the cache. Use `createChunkCache()`.
   *
   * @param maxBytes - The bound in bytes.
   * @returns The cache.
   */
  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  /**
   * Get a chunk, loading it once when it is not cached.
   *
   * @param key - The chunk's hash.
   * @param size - Its uncompressed size.
   * @param load - Writes the chunk into the buffer it gets and returns the view that holds it.
   * @returns The chunk, held until released.
   * @throws {unknown} Whatever `load` throws.
   */
  async acquire(
    key: string,
    size: number,
    load: (out: Uint8Array) => Promise<Uint8Array>,
  ): Promise<ChunkHandle> {
    const hit = this.#lru.get(key);
    if (hit) {
      this.#lru.delete(key);
      this.#lru.set(key, hit);
      this.stats.hits++;
      return this.#handle(hit);
    }
    let loading = this.#loading.get(key);
    if (!loading) {
      loading = this.#load(key, size, load);
      this.#loading.set(key, loading);
      void loading.then(
        () => this.#loading.delete(key),
        () => this.#loading.delete(key),
      );
    }
    // pinned while waiting: an eviction between the load's end and this caller's handle must
    // not give the buffer back to the pool
    this.#waiting.set(key, (this.#waiting.get(key) ?? 0) + 1);
    try {
      const entry = await loading;
      return this.#handle(entry);
    } finally {
      const left = this.#waiting.get(key)! - 1;
      if (left === 0) this.#waiting.delete(key);
      else this.#waiting.set(key, left);
    }
  }

  /**
   * Load a chunk into a pooled buffer and keep it if the bound allows.
   *
   * @param key - The chunk's hash.
   * @param size - Its uncompressed size.
   * @param load - Writes the chunk.
   * @returns The entry, not counted as held yet.
   * @throws {unknown} Whatever `load` throws; the buffer goes back to the pool.
   */
  async #load(
    key: string,
    size: number,
    load: (out: Uint8Array) => Promise<Uint8Array>,
  ): Promise<Entry> {
    const out = new Uint8Array(this.#take(size), 0, size);
    let data: Uint8Array;
    try {
      data = await load(out);
    } catch (error) {
      // a buffer moved to a worker and not returned is gone; one still here goes back
      if (out.buffer.byteLength > 0) this.#release(out.buffer as ArrayBuffer);
      throw error;
    }
    const entry: Entry = { data, refs: 0, cached: false };
    if (size <= this.maxBytes) {
      entry.cached = true;
      this.#lru.set(key, entry);
      this.#bytes += size;
      this.#evict();
    }
    return entry;
  }

  /**
   * Hold an entry.
   *
   * @param entry - The entry.
   * @returns A handle that releases it once.
   */
  #handle(entry: Entry): ChunkHandle {
    entry.refs++;
    let released = false;
    return {
      data: entry.data,
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (entry.refs === 0 && !entry.cached) this.#release(entry.data.buffer as ArrayBuffer);
      },
    };
  }

  /**
   * Drop the least recently used chunks until the cache is within its bound. A dropped chunk
   * that is still held goes back to the pool when its last handle is released.
   *
   * @returns Nothing.
   */
  #evict(): void {
    for (const [key, entry] of this.#lru) {
      if (this.#bytes <= this.maxBytes) break;
      this.#lru.delete(key);
      this.#bytes -= entry.data.byteLength;
      entry.cached = false;
      // a chunk someone still waits for goes back to the pool when its last handle is released
      if (entry.refs === 0 && !this.#waiting.has(key))
        this.#release(entry.data.buffer as ArrayBuffer);
    }
  }

  /**
   * A buffer of at least `size` bytes, from the pool or new.
   *
   * @param size - Bytes needed.
   * @returns An ArrayBuffer of exactly `size` bytes.
   */
  #take(size: number): ArrayBuffer {
    const free = this.#free.get(size)?.pop();
    if (free) {
      this.#pooled.delete(free);
      return free;
    }
    this.stats.allocated++;
    return new ArrayBuffer(size);
  }

  /**
   * Return a buffer to the pool after the current macrotask, so that a caller that got a view of
   * it can still copy from it. The pool keeps enough buffers to refill the cache, and a few for
   * chunks in flight; more are left to the garbage collector.
   *
   * @param buffer - The buffer.
   * @returns Nothing.
   */
  #release(buffer: ArrayBuffer): void {
    if (this.#pooled.has(buffer)) return;
    this.#pooled.add(buffer);
    this.#quarantine.push(buffer);
    if (this.#flushing) return;
    this.#flushing = true;
    setTimeout(() => {
      this.#flushing = false;
      const buffers = this.#quarantine;
      this.#quarantine = [];
      for (const b of buffers) {
        const list = this.#free.get(b.byteLength) ?? [];
        if (list.length < Math.ceil(this.maxBytes / b.byteLength) + 16) list.push(b);
        else this.#pooled.delete(b);
        this.#free.set(b.byteLength, list);
      }
    }, 0);
  }
}
