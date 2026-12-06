import type { LayerRef } from './manifest.ts';
import type { LayerIndex } from './pack.ts';
import type { ImageResolver } from './resolver.ts';

/**
 * Where fetched chunks are kept, compressed as they came, so that a later start does not fetch
 * them again. Keys are a chunk's hash (hex), `index-<layer hex>` for a layer index,
 * `boot-<hex>` for a one-byte mark that a part of a boot bundle is complete, and
 * `snapshot-<hex>` for a snapshot's file (tens of MB in one value).
 */
export interface ChunkStore {
  /**
   * The bytes stored under a key.
   *
   * @param key - A chunk hash, or one of the prefixed keys above.
   * @returns The bytes, or undefined when the store does not have them.
   */
  get(key: string): Promise<Uint8Array | undefined>;
  /**
   * Keep bytes under a key. Storing a key twice keeps either copy: content under one key never
   * changes.
   *
   * @param key - A chunk hash, or one of the prefixed keys above.
   * @param data - The bytes; the store must not keep a reference to them after it returns.
   * @returns A promise that settles once the bytes are stored.
   */
  put(key: string, data: Uint8Array): Promise<void>;
  /**
   * Whether the store has a key.
   *
   * @param key - A chunk hash, or one of the prefixed keys above.
   * @returns True when `get()` would return bytes.
   */
  has(key: string): Promise<boolean>;
}

/** Where the compressed chunks of an image come from. */
export interface ChunkSource {
  /**
   * Fetch one compressed chunk.
   *
   * @param layer - The layer it belongs to (its `url` may say where the layer lives).
   * @param hash - SHA-256 of the chunk's uncompressed content, hex.
   * @param signal - Aborts the fetch.
   * @returns The zstd-compressed chunk.
   */
  fetchChunk(layer: LayerRef, hash: string, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Fetch one part of a layer's boot bundle (`boot/<hash>.bin`), as a stream, so that its chunks
   * can be used as they arrive. Optional: a source without it fetches chunks one by one.
   *
   * @param layer - The layer.
   * @param hash - The part's hash.
   * @param signal - Aborts the fetch.
   * @returns The part's bytes.
   */
  fetchBootPart?(
    layer: LayerRef,
    hash: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>>;
}

/** Chunks of a layer's boot bundle, as its parts arrive. */
export interface BootChunks {
  /**
   * The compressed bytes of a chunk from the boot bundle: at once when its part has delivered it,
   * after it arrives when its part is on its way, or undefined when no part holds it (once every
   * part's header has arrived) or its part failed.
   *
   * @param hash - The chunk's hash.
   * @returns The compressed chunk, or undefined.
   */
  lookup(hash: string): Promise<Uint8Array | undefined>;
}

/** What a decoder hands back: buffers may move between threads, so it returns them. */
export interface DecodedChunk {
  /** The output buffer, now holding the chunk from offset 0 (the same memory as `out`, or the buffer that replaced it). */
  out: Uint8Array;
  /** Bytes written to `out`. */
  written: number;
  /** The compressed input, still readable (the same bytes, possibly in a new buffer). */
  compressed: Uint8Array;
}

/** Decompresses chunks into given buffers and checks them against their hash. */
export interface ChunkDecoder {
  /**
   * Decompress one chunk into `out` and check its SHA-256.
   *
   * @param compressed - The zstd-compressed chunk. The decoder may take its buffer (transfer it
   *   to a worker); use the returned `compressed` afterwards.
   * @param hash - The expected SHA-256 of the uncompressed chunk, hex.
   * @param out - Where to write; its buffer may be taken too, use the returned `out`.
   * @returns The output and input buffers and the number of bytes written.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when the content does not match the hash or does
   *   not fit `out`.
   */
  decode(compressed: Uint8Array, hash: string, out: Uint8Array): Promise<DecodedChunk>;
}

/** Options for a cache of decompressed chunks. */
export interface ChunkCacheOptions {
  /**
   * Bytes of decompressed chunks to keep, least recently used first out. The guest keeps what it
   * read in its own page cache, so this only has to cover reads that come back to a chunk soon.
   * 0 keeps none. Default 16 MiB.
   */
  maxBytes?: number;
}

/** Counters of a chunk cache, since it was created. */
export interface ChunkCacheStats {
  /** Chunk lookups answered from the cache. */
  hits: number;
  /** Chunks decompressed. */
  decoded: number;
  /** Milliseconds spent waiting for the decoder. */
  decodeMs: number;
  /** Chunks read from writes to a store that had not ended yet. */
  pendingChunks: number;
  /** Chunks and compressed bytes taken from boot bundle parts. */
  bootChunks: number;
  bootBytes: number;
  /** Chunks and compressed bytes read from a store. */
  storeChunks: number;
  storeBytes: number;
  /** Chunks and compressed bytes fetched from a source. */
  sourceChunks: number;
  sourceBytes: number;
  /** Buffers allocated for decompressed chunks (the rest were reused). */
  allocated: number;
}

/** A chunk in a cache, held until `release()`. */
export interface ChunkHandle {
  /** The chunk's bytes; valid until `release()` and, for a view returned to a caller, until the next macrotask. */
  readonly data: Uint8Array;
  /**
   * Let the cache reuse the chunk's buffer once nothing else holds it.
   *
   * @returns Nothing.
   */
  release(): void;
}

/**
 * Decompressed chunks shared by every layer that uses the cache: a small LRU bounded in bytes,
 * over a pool of buffers that are reused instead of allocated for each chunk.
 */
export interface ChunkCache {
  /** The bound, in bytes. */
  readonly maxBytes: number;
  /** Counters since the cache was created. */
  readonly stats: ChunkCacheStats;
  /**
   * Get a chunk, loading it once when it is not cached; concurrent calls for one key share the
   * load.
   *
   * @param key - The chunk's hash.
   * @param size - The chunk's uncompressed size.
   * @param load - Writes the chunk into the buffer it is given and returns the view that holds
   *   it (the buffer may have moved).
   * @returns The chunk, held until its handle is released.
   * @throws {unknown} Whatever `load` throws; nothing is cached then.
   */
  acquire(
    key: string,
    size: number,
    load: (out: Uint8Array) => Promise<Uint8Array>,
  ): Promise<ChunkHandle>;
}

/** What a chunked layer source needs. */
export interface ChunkedLayerOptions {
  layer: LayerRef;
  index: LayerIndex;
  source: ChunkSource;
  decoder: ChunkDecoder;
  /** Where fetched chunks are kept. Default: none. */
  store?: ChunkStore;
  /** Decompressed chunks. Default: the cache shared by everything that passes none (`defaultChunkCache()`). */
  cache?: ChunkCache;
  /** The layer's boot bundle, being fetched. Default: none. */
  boot?: BootChunks;
}

/** Options for loading an image. */
export interface LoadImageOptions {
  /** Where fetched chunks and layer indexes are kept. Default: none for a directory, a store in the cache directory (Node) or the browser's storage (browser) for a URL. */
  store?: ChunkStore;
  /** Headers for every request of an image loaded over HTTP. */
  headers?: Record<string, string>;
  /** Replaces the global fetch for an image loaded over HTTP. */
  fetch?: typeof fetch;
  /** Decompressed chunks. Default: the shared cache (`defaultChunkCache()`). */
  cache?: ChunkCache;
  /** Resolvers for references, tried before the built-in ones. */
  resolvers?: readonly ImageResolver[];
  /** Gets what a resolver warns about (a branch a CDN keeps stale). Default: `console.warn`. */
  onWarning?: (message: string) => void;
  /**
   * A token for a private image (Node only): sent as `Authorization: token <token>` to the
   * image's own origin, never to another host a manifest points at. For a private GitHub
   * repository, a token that can read it. A browser refuses it (`ERR_UNSUPPORTED`): whatever a
   * page holds, its visitors can read. Take it from the environment, never from code.
   */
  auth?: { token: string };
}

/** The browser's persistent store, which picks its backend on first use. */
export interface BrowserStore extends ChunkStore {
  /**
   * The backend it uses: OPFS when a test write there works, else IndexedDB, else memory.
   *
   * @returns The backend's name.
   */
  backend(): Promise<'opfs' | 'indexeddb' | 'memory'>;
}

/** One chunk held by a chunk cache (internal to the cache). */
export interface ChunkCacheEntry {
  data: Uint8Array;
  /** Handles not released yet, plus callers waiting for the chunk's load. */
  refs: number;
  /** In the LRU (counted in its bytes); false once evicted or when the cache keeps nothing. */
  cached: boolean;
}

/** The chunks an image is fetching for reads, so that work in the background can give way. */
export interface FetchActivity {
  /**
   * Count a fetch for a read until it settles.
   *
   * @param fetching - The fetch.
   * @returns It.
   */
  track<T>(fetching: Promise<T>): Promise<T>;
  /**
   * Wait until no fetch for a read has been under way for `quietMs`.
   *
   * @param quietMs - How long the quiet must last.
   * @param signal - Stops the wait.
   * @returns A promise that settles once it is quiet.
   * @throws {unknown} The signal's reason, when it aborts.
   */
  idle(quietMs: number, signal?: AbortSignal): Promise<void>;
}
