/** The index of one layer: `layers/<hex>.json`. */
export interface LayerIndex {
  /** Bytes per chunk; the last chunk may be shorter. */
  chunkSize: number;
  /** SHA-256 (hex) of each chunk's uncompressed content, or null for a chunk of only zeros. */
  chunks: Array<string | null>;
}

/** What packing a layer produced. */
export interface PackedLayer {
  /** `sha256:` of the whole erofs image. */
  digest: string;
  size: number;
  /** Chunks that are not all zeros. */
  chunks: number;
  /** Bytes of the compressed chunks this layer wrote or would have written. */
  compressedBytes: number;
}
