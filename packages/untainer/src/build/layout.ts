import { readErofs } from './erofs.ts';
import type { ReadLayout } from '../types/build.ts';

/**
 * The chunk size images are written with to be laid out (`mkfs.erofs --chunksize`): one block,
 * so that every block of a file can move on its own. mkfs.erofs still gives a file larger chunks
 * where its data is contiguous anyway.
 */
export const LAYOUT_CHUNK_SIZE = 4096;

/** The superblock's offset, and the feature bit that says it carries a CRC32C of its block. */
const SUPER_OFFSET = 1024;
const SB_CHECKSUM = 0x1;

/** CRC32C (Castagnoli) by byte. */
const CRC32C = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});

/**
 * Write the superblock's checksum again, as the kernel checks it: CRC32C, seeded with ~0 and not
 * inverted at the end, of the rest of block 0 from the superblock on, with the checksum field
 * zero. Block 0 also holds the first inodes, whose chunk indexes the layout rewrites.
 *
 * @param view - The image.
 * @param blockSize - Its block size.
 * @returns Nothing.
 */
export function writeSuperChecksum(view: DataView, blockSize: number): void {
  if (!(view.getUint32(SUPER_OFFSET + 8, true) & SB_CHECKSUM)) return;
  view.setUint32(SUPER_OFFSET + 4, 0, true);
  let crc = 0xffffffff;
  for (let i = SUPER_OFFSET; i < blockSize; i++) {
    crc = CRC32C[(crc ^ view.getUint8(i)) & 0xff]! ^ (crc >>> 8);
  }
  view.setUint32(SUPER_OFFSET + 4, crc >>> 0, true);
}

/**
 * Lay out an erofs image that `mkfs.erofs --chunksize` wrote (every file chunk-based) by what a
 * start of it reads: the chunks of file data the start read move to the front of the data area,
 * the others follow, both in their old order, and every file's chunk index is rewritten to match.
 * The tree and the image's size stay as they are (only chunk indexes and the superblock's checksum
 * change in the metadata), so the result is the same
 * file system with the start's data packed into as few blocks, and so as few image chunks, as it
 * can be. The order depends only on which blocks were read, not on when.
 *
 * @param image - The image.
 * @param readBlocks - The blocks a start read (any order; metadata blocks are ignored).
 * @returns The new image, and how many of its data blocks the start reads.
 * @throws {Error} When the image's data area is not what `mkfs.erofs --chunksize` writes: file
 *   chunks that leave gaps, or flat file data inside it.
 */
export function layoutByReads(image: Uint8Array, readBlocks: Iterable<number>): ReadLayout {
  const fs = readErofs(image);
  const blockSize = fs.blockSize;
  const total = image.length / blockSize;
  // every range of blocks a chunk of file data takes (a file's last chunk holds only what is left
  // of the file); identical chunks share one range, and a short one may share the start of a
  // longer one, so ranges that overlap become one extent, which moves as a whole
  const ranges: Array<[start: number, end: number]> = [];
  let flatEnd = 0;
  for (const entry of fs.entries) {
    if (entry.blocks.count) flatEnd = Math.max(flatEnd, entry.blocks.start + entry.blocks.count);
    if (!entry.chunks) continue;
    const { blocks, addresses } = entry.chunks;
    addresses.forEach((address, i) => {
      if (address < 0) return;
      const length = Math.min(blocks, Math.ceil((entry.size - i * blocks * blockSize) / blockSize));
      ranges.push([address, address + length]);
    });
  }
  if (!ranges.length) return { image, dataStart: total, dataBlocks: 0, readDataBlocks: 0 };
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const extents: Array<[start: number, end: number]> = [];
  for (const [start, end] of ranges) {
    const last = extents.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else extents.push([start, end]);
  }
  const dataStart = extents[0]![0];
  if (flatEnd > dataStart) {
    throw new Error('erofs layout: flat file data inside the data area');
  }
  let end = dataStart;
  for (const [start, stop] of extents) {
    if (start !== end) throw new Error(`erofs layout: data does not continue at block ${end}`);
    end = stop;
  }
  if (end > total) throw new Error('erofs layout: data runs past the end of the image');
  const read = new Set(readBlocks);
  /**
   * Whether the start read any block of an extent.
   *
   * @param extent - Its first block and the block after it.
   * @returns True when it did.
   */
  const hot = (extent: [number, number]) => {
    for (let b = extent[0]; b < extent[1]; b++) if (read.has(b)) return true;
    return false;
  };
  const first = extents.filter(hot);
  const rest = extents.filter((e) => !hot(e));
  // where each extent goes, by its old first block
  const moved = new Map<number, number>();
  const out = image.slice();
  let next = dataStart;
  for (const [start, stop] of [...first, ...rest]) {
    out.set(image.subarray(start * blockSize, stop * blockSize), next * blockSize);
    moved.set(start, next);
    next += stop - start;
  }
  const starts = extents.map(([start]) => start);
  /**
   * The new address of a block: its extent's new place, plus its offset in the extent.
   *
   * @param address - The old address.
   * @returns The new one.
   */
  const relocate = (address: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= address) lo = mid;
      else hi = mid - 1;
    }
    return moved.get(starts[lo]!)! + (address - starts[lo]!);
  };
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const entry of fs.entries) {
    entry.chunks?.addresses.forEach((address, i) => {
      if (address >= 0) view.setUint32(entry.chunks!.addressAt[i]!, relocate(address), true);
    });
  }
  writeSuperChecksum(view, blockSize);
  return {
    image: out,
    dataStart,
    dataBlocks: end - dataStart,
    readDataBlocks: first.reduce((n, [start, stop]) => n + stop - start, 0),
  };
}
