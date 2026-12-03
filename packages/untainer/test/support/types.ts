import type { TarEntryType } from '../../src/types/tar.ts';

/** One path of a flattened image, as the layers describe it. */
export interface TreeEntry {
  type: Exclude<TarEntryType, 'hardlink'>;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  /** Size and md5 of a regular file's content; null otherwise. */
  size: number | null;
  md5: string | null;
  /** Target of a symlink; null otherwise. */
  link: string | null;
  /** `major:minor` of a device; null otherwise. */
  dev: string | null;
  /** Extended attributes, values as hex. */
  xattrs: Record<string, string>;
}

/** The image the layers describe, once applied in order. */
export interface FlatTree {
  /** Absolute paths (`/` for the root) to their entries. */
  tree: Map<string, TreeEntry>;
  /** Paths of regular files that share an inode, each group sorted, groups sorted. */
  hardlinkGroups: string[][];
}
