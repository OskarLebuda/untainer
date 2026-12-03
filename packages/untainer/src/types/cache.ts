/** An image in the cache directory (`images/`), as `untainer images` lists it. */
export interface CachedImage {
  /** Its directory. */
  dir: string;
  /** `name:tag` from its manifest, or undefined for a directory that holds no valid image. */
  name?: string;
  /** The reference it was built from. */
  source?: string;
  /** Bytes on disk. */
  bytes: number;
  /** When it was written (its manifest's modification time). */
  created: Date;
}

/** One part of the cache directory and its size. */
export interface CachePart {
  /** For example `blobs`. */
  name: string;
  /** What it holds. */
  description: string;
  bytes: number;
  files: number;
}

/** One thing `untainer prune` removes. */
export interface PruneItem {
  path: string;
  bytes: number;
  /** Why it goes. */
  reason: string;
}
