/** The kind of an erofs inode, from its mode. */
export type ErofsEntryType = 'file' | 'dir' | 'symlink' | 'char' | 'block' | 'fifo' | 'socket';

/** One path of an erofs image, as `readErofs()` finds it. */
export interface ErofsEntry {
  /** Path below the root, without a leading slash; the root is `''`. */
  path: string;
  type: ErofsEntryType;
  /** The inode's number in the image (its position in the metadata area). */
  nid: number;
  /** Permission bits, including setuid, setgid and sticky. */
  mode: number;
  uid: number;
  gid: number;
  /** Seconds since the epoch. */
  mtime: number;
  nlink: number;
  size: number;
  /** For a symlink, its target. */
  linkname?: string;
  /** For a character or block device. */
  devmajor?: number;
  devminor?: number;
  xattrs: Record<string, Uint8Array>;
  /** The blocks that hold the start of its data (all of it but an inline tail), for a flat layout. */
  blocks: { start: number; count: number };
  /**
   * For the chunk-based layout: the address of each of its chunks (-1 for a hole), where each
   * address sits in the image (its index entry, `addressAt`) and the chunk size in blocks.
   */
  chunks?: { blocks: number; addresses: number[]; addressAt: number[] };
  /** Where the tail of its data sits inside the metadata (FLAT_INLINE), in bytes. */
  inline?: { offset: number; length: number };
  /** The block that holds its inode. */
  inodeBlock: number;
}

/** An erofs image read by `readErofs()`. */
export interface ErofsImage {
  blockSize: number;
  /** Every path, depth-first in name order; hard links appear once per path, with the same `nid`. */
  entries: ErofsEntry[];
  /**
   * The content of a regular file or the target of a symlink.
   *
   * @param entry - One of `entries`.
   * @returns Its bytes.
   */
  data(entry: ErofsEntry): Uint8Array;
}
