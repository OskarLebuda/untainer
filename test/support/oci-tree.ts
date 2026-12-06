import { createHash } from 'node:crypto';
import type { TarEntry } from '../../src/types/tar.ts';
import type { FlatTree, TreeEntry } from './types.ts';

/**
 * Apply OCI layers in order and describe the resulting file tree, independently of any file
 * system: the reference a built image is compared with. Rules: a later entry replaces an earlier
 * one (a directory keeps its children and takes the new attributes); `.wh.NAME` deletes NAME and
 * everything below it; `.wh..wh..opq` deletes what lower layers put in its directory; a hard link
 * shares its target's entry.
 *
 * @param layers - The entries of each layer, bottom layer first.
 * @returns The tree and its hard-link groups.
 * @throws {Error} When a hard link points at a path that does not exist.
 */
export function flattenLayers(layers: readonly TarEntry[][]): FlatTree {
  const tree = new Map<string, { entry: TreeEntry; layer: number; inode: number }>();
  let inode = 0;
  for (const [layer, entries] of layers.entries()) {
    for (const e of entries) {
      const path = normalize(e.name);
      if (basename(path) === '.wh..wh..opq') {
        const dir = dirname(path);
        for (const [p, v] of tree)
          if (inside(p, dir) && p !== dir && v.layer < layer) tree.delete(p);
      }
    }
    for (const e of entries) {
      const path = normalize(e.name);
      const base = basename(path);
      if (base === '.wh..wh..opq') continue;
      if (base.startsWith('.wh.')) {
        const target = joinPath(dirname(path), base.slice(4));
        for (const p of tree.keys()) if (inside(p, target)) tree.delete(p);
        continue;
      }
      if (e.type === 'hardlink') {
        const target = tree.get(normalize(e.linkname));
        if (!target) throw new Error(`hard link ${path} points at missing ${e.linkname}`);
        tree.set(path, target);
        continue;
      }
      const entry: TreeEntry = {
        type: e.type,
        mode: e.mode,
        uid: e.uid,
        gid: e.gid,
        mtime: Math.floor(e.mtime),
        size: e.type === 'file' ? e.data.length : null,
        md5: e.type === 'file' ? createHash('md5').update(e.data).digest('hex') : null,
        link: e.type === 'symlink' ? e.linkname : null,
        dev: e.type === 'char' || e.type === 'block' ? `${e.devmajor}:${e.devminor}` : null,
        xattrs: Object.fromEntries(
          Object.entries(e.xattrs).map(([k, v]) => [k, Buffer.from(v).toString('hex')]),
        ),
      };
      const existing = tree.get(path);
      if (existing && existing.entry.type === 'dir' && entry.type === 'dir') {
        Object.assign(existing.entry, {
          mode: entry.mode,
          uid: entry.uid,
          gid: entry.gid,
          mtime: entry.mtime,
          xattrs: entry.xattrs,
        });
      } else {
        tree.set(path, { entry, layer, inode: ++inode });
      }
    }
  }
  const groups = new Map<number, string[]>();
  for (const [path, v] of tree) {
    if (v.entry.type === 'file') groups.set(v.inode, [...(groups.get(v.inode) ?? []), path]);
  }
  return {
    tree: new Map([...tree].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, v]) => [p, v.entry])),
    hardlinkGroups: [...groups.values()]
      .filter((g) => g.length > 1)
      .map((g) => g.sort())
      .sort((a, b) => (a[0]! < b[0]! ? -1 : 1)),
  };
}

/**
 * Turn a tar entry name into an absolute path: `./a/b/` and `a/b` both become `/a/b`.
 *
 * @param name - The name as written in the archive.
 * @returns The absolute path, `/` for the root.
 */
function normalize(name: string): string {
  const parts = name.split('/').filter((p) => p !== '' && p !== '.');
  return `/${parts.join('/')}`;
}

/**
 * The last component of an absolute path.
 *
 * @param path - An absolute path.
 * @returns Its file name; empty for the root.
 */
function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * The directory of an absolute path.
 *
 * @param path - An absolute path.
 * @returns Its parent, `/` for top-level paths.
 */
function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

/**
 * Join a directory and a name.
 *
 * @param dir - An absolute directory path.
 * @param name - A file name.
 * @returns The absolute path of `name` in `dir`.
 */
function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/**
 * Whether `path` is `dir` itself or somewhere below it.
 *
 * @param path - An absolute path.
 * @param dir - An absolute directory path.
 * @returns True when `path` is `dir` or inside it.
 */
function inside(path: string, dir: string): boolean {
  return path === dir || (dir === '/' ? path !== '/' : path.startsWith(`${dir}/`));
}
