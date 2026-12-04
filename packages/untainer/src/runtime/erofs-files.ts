import type { LayerSource } from '../types/layer.ts';

/** The superblock's offset and magic (linux/fs/erofs/erofs_fs.h). */
const SUPER_OFFSET = 1024;
const MAGIC = 0xe0f5e1e2;
const FLAT_PLAIN = 0;
const FLAT_INLINE = 2;
const CHUNK_BASED = 4;
const NULL_ADDR = 0xffffffff;

/**
 * The files of an erofs layer with data in the given byte ranges: what a container could not
 * read when the chunks that hold those ranges could not be fetched. Walks the image's tree through
 * the layer itself, reading only metadata (inodes, directories, chunk indexes), most of which a
 * container that ran has read already. Answers what it can: a metadata read that fails, or a
 * layout it does not know, leaves those files out.
 *
 * @param layer - The layer.
 * @param ranges - Byte ranges of the layer, `[start, end)`.
 * @returns Absolute paths, sorted.
 */
export async function filesAt(
  layer: LayerSource,
  ranges: ReadonlyArray<readonly [number, number]>,
): Promise<string[]> {
  /**
   * A little-endian view of `length` bytes of the layer at `offset`.
   *
   * @param offset - Where.
   * @param length - How many.
   * @returns A view of them.
   */
  const view = async (offset: number, length: number) => {
    const bytes = await layer.read(offset, length);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const found = new Set<string>();
  try {
    const sb = await view(SUPER_OFFSET, 128);
    if (sb.getUint32(0, true) !== MAGIC) return [];
    const blockSize = 1 << sb.getUint8(12);
    const rootNid = sb.getUint16(14, true);
    const metaStart = sb.getUint32(40, true) * blockSize;
    /**
     * Whether a byte range of the layer overlaps one asked about.
     *
     * @param start - Its first byte.
     * @param end - The byte after it.
     * @returns True when it does.
     */
    const hits = (start: number, end: number) => ranges.some(([a, b]) => start < b && a < end);
    /**
     * Read an inode: its type, size, and where its data lies.
     *
     * @param nid - Its number.
     * @returns What `walk` needs of it.
     */
    const inode = async (nid: number) => {
      const at = metaStart + nid * 32;
      const v = await view(at, 64);
      const format = v.getUint16(0, true);
      const extended = (format & 1) === 1;
      const layout = (format >> 1) & 7;
      const xattrCount = v.getUint16(2, true);
      const mode = v.getUint16(4, true);
      const size = extended ? Number(v.getBigUint64(8, true)) : v.getUint32(8, true);
      const u = v.getUint32(16, true);
      const inlineAt = at + (extended ? 64 : 32) + (xattrCount ? 12 + (xattrCount - 1) * 4 : 0);
      return { mode, size, layout, u, inlineAt };
    };
    /**
     * The byte ranges of a file's data in the layer, in file order: for each, where it starts in
     * the layer and how long it is.
     *
     * @param i - The inode.
     * @returns The ranges.
     */
    const extents = async (i: Awaited<ReturnType<typeof inode>>) => {
      const out: Array<[number, number]> = [];
      if (i.layout === CHUNK_BASED) {
        const format = i.u & 0xffff;
        const chunkBytes = blockSize << (format & 0x1f);
        const unit = format & 0x20 ? 8 : 4;
        const count = Math.ceil(i.size / chunkBytes);
        const first = Math.ceil(i.inlineAt / unit) * unit;
        const index = await view(first, count * unit);
        for (let c = 0; c < count; c++) {
          const address = index.getUint32(c * unit + (unit === 8 ? 4 : 0), true);
          const length = Math.min(chunkBytes, i.size - c * chunkBytes);
          out.push([address === NULL_ADDR ? -1 : address * blockSize, length]);
        }
      } else if (i.layout === FLAT_PLAIN || i.layout === FLAT_INLINE) {
        const full =
          i.layout === FLAT_INLINE ? Math.floor(i.size / blockSize) : Math.ceil(i.size / blockSize);
        if (full) out.push([i.u * blockSize, Math.min(i.size, full * blockSize)]);
        const tail = i.size - full * blockSize;
        if (i.layout === FLAT_INLINE && tail > 0) out.push([i.inlineAt, tail]);
      }
      return out;
    };
    /**
     * Visit a directory's entries, depth first.
     *
     * @param path - The directory's path.
     * @param dir - Its inode.
     * @returns A promise that settles once visited.
     */
    const walk = async (path: string, dir: Awaited<ReturnType<typeof inode>>): Promise<void> => {
      const parts = await Promise.all(
        (await extents(dir)).map(async ([at, length]) =>
          at < 0 ? new Uint8Array(length) : layer.read(at, length),
        ),
      );
      const bytes = new Uint8Array(dir.size);
      let filled = 0;
      for (const p of parts) {
        bytes.set(p.subarray(0, dir.size - filled), filled);
        filled += p.length;
      }
      const decoder = new TextDecoder();
      for (let block = 0; block < bytes.length; block += blockSize) {
        const end = Math.min(bytes.length, block + blockSize);
        const v = new DataView(bytes.buffer, bytes.byteOffset + block, end - block);
        const count = v.getUint16(8, true) / 12;
        for (let k = 0; k < count; k++) {
          const nid = Number(v.getBigUint64(k * 12, true));
          const nameOff = v.getUint16(k * 12 + 8, true);
          const nameEnd = k + 1 < count ? v.getUint16((k + 1) * 12 + 8, true) : end - block;
          let name = decoder.decode(bytes.subarray(block + nameOff, block + nameEnd));
          const nul = name.indexOf('\0');
          if (nul >= 0) name = name.slice(0, nul);
          if (name === '.' || name === '..') continue;
          const child = await inode(nid).catch(() => undefined);
          if (!child) continue;
          const childPath = `${path}/${name}`;
          const type = child.mode & 0o170000;
          if (type === 0o040000) {
            await walk(childPath, child).catch(() => {});
          } else if (type === 0o100000) {
            const data = await extents(child).catch(() => []);
            if (data.some(([at, length]) => at >= 0 && hits(at, at + length))) found.add(childPath);
          }
        }
      }
    };
    await walk('', await inode(rootNid));
  } catch {
    // what could not be read is left out
  }
  return [...found].sort();
}
