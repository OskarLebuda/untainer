import type { ErofsEntry, ErofsImage } from '../types/erofs.ts';
import type { TarEntryInput } from '../types/tar.ts';

/**
 * Whether two values of an xattr map are the same.
 *
 * @param a - One map.
 * @param b - The other.
 * @returns True when they have the same names and bytes.
 */
function sameXattrs(a: Record<string, Uint8Array>, b: Record<string, Uint8Array>): boolean {
  const names = Object.keys(a);
  if (names.length !== Object.keys(b).length) return false;
  return names.every((n) => b[n] !== undefined && sameBytes(a[n]!, b[n]!));
}

/**
 * Whether two byte arrays hold the same bytes.
 *
 * @param a - One.
 * @param b - The other.
 * @returns True when they do.
 */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The parent of a path.
 *
 * @param path - A path below the root, without a leading slash.
 * @returns Its parent, `''` for the root.
 */
function parentOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

/**
 * What an image adds to a base, as a tar for `mkfs.erofs --tar=f --aufs`: every path that is new
 * or differs from the base (type, mode, owner, mtime, xattrs, content, link target, device, link
 * count), the directories above them with the image's attributes (overlayfs shows an upper
 * directory's attributes), and an AUFS whiteout (`.wh.<name>`) for every path of the base the
 * image does not have. Laid over the base with overlayfs, the result is the image's tree. A hard
 * link group with any member that differs goes into the result whole, since overlayfs cannot link
 * across layers.
 *
 * @param base - The base's erofs image.
 * @param image - The whole image's erofs image (base included).
 * @returns The tar's entries, parents before children; empty when the image is the base.
 */
export function rebaseEntries(base: ErofsImage, image: ErofsImage): TarEntryInput[] {
  const lower = new Map(base.entries.map((e) => [e.path, e]));
  const upper = new Map(image.entries.map((e) => [e.path, e]));
  /**
   * Whether a path of the image is the same in the base.
   *
   * @param e - The image's entry.
   * @returns True when the base has the same thing at that path.
   */
  const same = (e: ErofsEntry): boolean => {
    const b = lower.get(e.path);
    if (!b || b.type !== e.type) return false;
    if (b.mode !== e.mode || b.uid !== e.uid || b.gid !== e.gid || b.mtime !== e.mtime)
      return false;
    if (!sameXattrs(b.xattrs, e.xattrs)) return false;
    if (e.type === 'symlink') return b.linkname === e.linkname;
    if (e.type === 'char' || e.type === 'block') {
      return b.devmajor === e.devmajor && b.devminor === e.devminor;
    }
    if (e.type === 'file') {
      return b.size === e.size && b.nlink === e.nlink && sameBytes(base.data(b), image.data(e));
    }
    return true;
  };
  const changed = new Set(image.entries.filter((e) => e.path && !same(e)).map((e) => e.path));
  // hard links: a group goes up whole when any member differs
  const groups = new Map<number, string[]>();
  for (const e of image.entries) {
    if (e.type === 'file' && e.nlink > 1) groups.set(e.nid, [...(groups.get(e.nid) ?? []), e.path]);
  }
  for (const paths of groups.values()) {
    if (paths.some((p) => changed.has(p))) for (const p of paths) changed.add(p);
  }
  // the topmost paths of the base the image does not have
  const removed = base.entries
    .filter((e) => e.path && !upper.has(e.path) && upper.has(parentOf(e.path)))
    .map((e) => e.path);
  const dirs = new Set<string>();
  for (const p of [...changed, ...removed]) {
    for (let d = parentOf(p); ; d = parentOf(d)) {
      dirs.add(d);
      if (!d) break;
    }
  }
  if (!changed.size && !removed.length) return [];
  const whiteouts = new Map<string, string[]>();
  for (const p of removed) whiteouts.set(parentOf(p), [...(whiteouts.get(parentOf(p)) ?? []), p]);
  const out: TarEntryInput[] = [];
  const linked = new Map<number, string>();
  for (const e of image.entries) {
    if (!changed.has(e.path) && !dirs.has(e.path)) continue;
    const name = e.path === '' ? './' : e.type === 'dir' ? `${e.path}/` : e.path;
    const head = {
      name,
      mode: e.mode,
      uid: e.uid,
      gid: e.gid,
      mtime: e.mtime,
      xattrs: e.xattrs,
    };
    if (e.type === 'file' && e.nlink > 1 && linked.has(e.nid)) {
      out.push({ ...head, type: 'hardlink', linkname: linked.get(e.nid)! });
    } else if (e.type === 'file') {
      if (e.nlink > 1) linked.set(e.nid, e.path);
      out.push({ ...head, type: 'file', data: image.data(e) });
    } else if (e.type === 'symlink') {
      out.push({ ...head, type: 'symlink', linkname: e.linkname ?? '' });
    } else if (e.type === 'char' || e.type === 'block') {
      out.push({ ...head, type: e.type, devmajor: e.devmajor, devminor: e.devminor });
    } else if (e.type === 'dir' || e.type === 'fifo') {
      out.push({ ...head, type: e.type });
    }
    for (const gone of e.type === 'dir' ? (whiteouts.get(e.path) ?? []) : []) {
      const at = gone.lastIndexOf('/');
      out.push({ name: `${e.path ? `${e.path}/` : ''}.wh.${gone.slice(at + 1)}`, mode: 0o600 });
    }
  }
  return out;
}
