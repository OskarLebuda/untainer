/** Kind of a tar entry, as untainer uses it. */
export type TarEntryType = 'file' | 'dir' | 'symlink' | 'hardlink' | 'char' | 'block' | 'fifo';

/** One entry of a tar archive, with its PAX extensions applied. */
export interface TarEntry {
  /** Path inside the archive, as written there (may start with `./`, directories may end with `/`). */
  name: string;
  type: TarEntryType;
  /** Permission bits, including setuid, setgid and sticky. */
  mode: number;
  uid: number;
  gid: number;
  /** Seconds since the epoch; PAX headers may give fractions. */
  mtime: number;
  /** Target of a symlink or hard link. */
  linkname: string;
  devmajor: number;
  devminor: number;
  /** Extended attributes from `SCHILY.xattr.*` PAX records, as raw bytes. */
  xattrs: Record<string, Uint8Array>;
  /** Length of a regular file's content in bytes, also when it was not read; 0 for other types. */
  size: number;
  /** Where the entry's content starts in the archive, in bytes from its beginning. */
  offset: number;
  /** Content of a regular file; empty for every other type. */
  data: Uint8Array;
}

/** What `writeTar()` takes for one entry; omitted fields get neutral defaults. */
export interface TarEntryInput {
  name: string;
  type?: TarEntryType;
  mode?: number;
  uid?: number;
  gid?: number;
  mtime?: number;
  linkname?: string;
  devmajor?: number;
  devminor?: number;
  xattrs?: Record<string, Uint8Array>;
  data?: Uint8Array;
}
