import type { ErofsEntry, ErofsEntryType, ErofsImage } from '../types/erofs.ts';

/** The superblock's offset and magic (linux/fs/erofs/erofs_fs.h). */
const SUPER_OFFSET = 1024;
const MAGIC = 0xe0f5e1e2;

/** Data layouts of an inode (`i_format >> 1 & 7`) that keep the data uncompressed in blocks. */
const FLAT_PLAIN = 0;
const FLAT_INLINE = 2;
/** Each chunk of the file has its own address, in an index after the inode. */
const CHUNK_BASED = 4;
/** In a chunk-based inode's `i_u`: chunk size bits, and whether the index has 8-byte entries. */
const CHUNK_BLKBITS_MASK = 0x1f;
const CHUNK_INDEXES = 0x20;
/** An index entry for a chunk that is a hole. */
const NULL_ADDR = 0xffffffff;

/** The name prefixes of xattr name indexes. */
const XATTR_PREFIX: Record<number, string> = {
  1: 'user.',
  2: 'system.posix_acl_access',
  3: 'system.posix_acl_default',
  4: 'trusted.',
  6: 'security.',
};

/** File types by the high bits of a mode. */
const TYPES: Record<number, ErofsEntryType> = {
  0o100000: 'file',
  0o040000: 'dir',
  0o120000: 'symlink',
  0o020000: 'char',
  0o060000: 'block',
  0o010000: 'fifo',
  0o140000: 'socket',
};

/**
 * Read the tree of an uncompressed erofs image, as `mkfs.erofs` writes it without `-z`: every
 * path with its inode's attributes and extended attributes, and where its data lies (flat, or
 * chunk-based with `--chunksize`). Enough to map the blocks a start reads back to files, and to
 * move data blocks. Compressed layouts are not supported.
 *
 * @param image - The whole image.
 * @returns Its entries, and a way to read a file's content.
 * @throws {Error} When the image is not erofs, or uses a layout this reader does not know.
 */
export function readErofs(image: Uint8Array): ErofsImage {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  if (view.getUint32(SUPER_OFFSET, true) !== MAGIC) throw new Error('erofs: bad magic');
  const blockSize = 1 << view.getUint8(SUPER_OFFSET + 12);
  const rootNid = view.getUint16(SUPER_OFFSET + 14, true);
  const buildTime = Number(view.getBigUint64(SUPER_OFFSET + 24, true));
  const metaStart = view.getUint32(SUPER_OFFSET + 40, true) * blockSize;
  const xattrStart = view.getUint32(SUPER_OFFSET + 44, true) * blockSize;
  const decoder = new TextDecoder();
  const entries: ErofsEntry[] = [];

  /**
   * One xattr entry at an offset: its full name, its value, and where the next one starts.
   *
   * @param at - The entry's offset in the image.
   * @returns The name, the value and the offset after the entry (aligned to 4).
   * @throws {Error} For a name index this reader does not know.
   */
  const xattrAt = (at: number): { name: string; value: Uint8Array; next: number } => {
    const nameLength = view.getUint8(at);
    const index = view.getUint8(at + 1);
    const valueSize = view.getUint16(at + 2, true);
    const prefix = index === 0 ? '' : XATTR_PREFIX[index];
    if (prefix === undefined) throw new Error(`erofs: xattr name index ${index}`);
    const name = prefix + decoder.decode(image.subarray(at + 4, at + 4 + nameLength));
    const value = image.slice(at + 4 + nameLength, at + 4 + nameLength + valueSize);
    return { name, value, next: at + Math.ceil((4 + nameLength + valueSize) / 4) * 4 };
  };

  /**
   * Read one inode.
   *
   * @param nid - Its number.
   * @param path - The path it was found at.
   * @returns The entry.
   * @throws {Error} For a compressed or chunk-based layout, or an unknown file type.
   */
  const inode = (nid: number, path: string): ErofsEntry => {
    const at = metaStart + nid * 32;
    const format = view.getUint16(at, true);
    const extended = (format & 1) === 1;
    const layout = (format >> 1) & 7;
    const xattrCount = view.getUint16(at + 2, true);
    const fullMode = view.getUint16(at + 4, true);
    const type = TYPES[fullMode & 0o170000];
    if (!type) throw new Error(`erofs: ${path}: mode ${fullMode.toString(8)}`);
    const size = extended ? Number(view.getBigUint64(at + 8, true)) : view.getUint32(at + 8, true);
    const u = view.getUint32(at + 16, true);
    const fields = extended
      ? {
          uid: view.getUint32(at + 24, true),
          gid: view.getUint32(at + 28, true),
          mtime: Number(view.getBigUint64(at + 32, true)),
          nlink: view.getUint32(at + 44, true),
        }
      : {
          uid: view.getUint16(at + 24, true),
          gid: view.getUint16(at + 26, true),
          // a compact inode's time is relative to the image's build time
          mtime: buildTime + view.getUint32(at + 12, true),
          nlink: view.getUint16(at + 6, true),
        };
    const inodeSize = extended ? 64 : 32;
    const xattrSize = xattrCount ? 12 + (xattrCount - 1) * 4 : 0;
    const xattrs: Record<string, Uint8Array> = {};
    if (xattrCount) {
      const header = at + inodeSize;
      const shared = view.getUint8(header + 4);
      for (let i = 0; i < shared; i++) {
        const { name, value } = xattrAt(xattrStart + view.getUint32(header + 12 + i * 4, true) * 4);
        xattrs[name] = value;
      }
      for (let p = header + 12 + shared * 4; p < at + inodeSize + xattrSize;) {
        const { name, value, next } = xattrAt(p);
        xattrs[name] = value;
        p = next;
      }
    }
    const entry: ErofsEntry = {
      path,
      type,
      nid,
      mode: fullMode & 0o7777,
      ...fields,
      size,
      xattrs,
      blocks: { start: 0, count: 0 },
      inodeBlock: Math.floor(at / blockSize),
    };
    if (type === 'char' || type === 'block') {
      entry.devmajor = (u & 0xfff00) >>> 8;
      entry.devminor = (u & 0xff) | ((u >>> 12) & 0xfff00);
      entry.size = 0;
      return entry;
    }
    if (type === 'fifo' || type === 'socket') return { ...entry, size: 0 };
    if (layout === CHUNK_BASED) {
      const format = u & 0xffff;
      const chunkBlocks = 1 << (format & CHUNK_BLKBITS_MASK);
      const unit = format & CHUNK_INDEXES ? 8 : 4;
      const count = Math.ceil(size / (chunkBlocks * blockSize));
      const first = Math.ceil((at + inodeSize + xattrSize) / unit) * unit;
      const addresses: number[] = [];
      const addressAt: number[] = [];
      for (let i = 0; i < count; i++) {
        const where = first + i * unit + (unit === 8 ? 4 : 0);
        const address = view.getUint32(where, true);
        addresses.push(address === NULL_ADDR ? -1 : address);
        addressAt.push(where);
      }
      entry.chunks = { blocks: chunkBlocks, addresses, addressAt };
      return entry;
    }
    if (layout !== FLAT_PLAIN && layout !== FLAT_INLINE) {
      throw new Error(`erofs: ${path}: data layout ${layout} is not supported`);
    }
    const full =
      layout === FLAT_INLINE ? Math.floor(size / blockSize) : Math.ceil(size / blockSize);
    entry.blocks = { start: full ? u : 0, count: full };
    const tail = size - full * blockSize;
    if (layout === FLAT_INLINE && tail > 0) {
      entry.inline = { offset: at + inodeSize + xattrSize, length: tail };
    }
    return entry;
  };

  /**
   * The content of an entry.
   *
   * @param entry - A file, a symlink or a directory.
   * @returns Its bytes.
   */
  const data = (entry: ErofsEntry): Uint8Array => {
    const out = new Uint8Array(entry.size);
    if (entry.chunks) {
      const bytes = entry.chunks.blocks * blockSize;
      entry.chunks.addresses.forEach((address, i) => {
        if (address < 0) return;
        const length = Math.min(bytes, entry.size - i * bytes);
        out.set(image.subarray(address * blockSize, address * blockSize + length), i * bytes);
      });
      return out;
    }
    const head = Math.min(entry.size, entry.blocks.count * blockSize);
    if (head) {
      const from = entry.blocks.start * blockSize;
      out.set(image.subarray(from, from + head));
    }
    if (entry.inline) {
      out.set(image.subarray(entry.inline.offset, entry.inline.offset + entry.inline.length), head);
    }
    return out;
  };

  /**
   * Read a directory's entries, then each child, depth-first in name order.
   *
   * @param dir - The directory.
   * @returns Nothing.
   */
  const walk = (dir: ErofsEntry): void => {
    const bytes = data(dir);
    const children: Array<{ name: string; nid: number }> = [];
    for (let block = 0; block < bytes.length; block += blockSize) {
      const end = Math.min(bytes.length, block + blockSize);
      const v = new DataView(bytes.buffer, bytes.byteOffset + block, end - block);
      const count = v.getUint16(8, true) / 12;
      for (let i = 0; i < count; i++) {
        const nid = Number(v.getBigUint64(i * 12, true));
        const nameOff = v.getUint16(i * 12 + 8, true);
        const nameEnd = i + 1 < count ? v.getUint16((i + 1) * 12 + 8, true) : end - block;
        let name = decoder.decode(bytes.subarray(block + nameOff, block + nameEnd));
        const nul = name.indexOf('\0');
        if (nul >= 0) name = name.slice(0, nul);
        if (name !== '.' && name !== '..') children.push({ name, nid });
      }
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const entry = inode(child.nid, dir.path ? `${dir.path}/${child.name}` : child.name);
      if (entry.type === 'symlink') entry.linkname = decoder.decode(data(entry));
      entries.push(entry);
      if (entry.type === 'dir') walk(entry);
    }
  };

  const root = inode(rootNid, '');
  entries.push(root);
  walk(root);
  return { blockSize, entries, data };
}
