import type { LayerRef } from './manifest.ts';
import type { LayerIndex } from './pack.ts';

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
}

/** What a chunked layer source needs. */
export interface ChunkedLayerOptions {
  layer: LayerRef;
  index: LayerIndex;
  source: ChunkSource;
  /** Decompress one zstd chunk. */
  decompress: (compressed: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  /** Bytes of uncompressed chunks to keep in memory. Default 64 MiB. */
  cacheBytes?: number;
}
