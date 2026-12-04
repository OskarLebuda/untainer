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
function writeSuperChecksum(view: DataView, blockSize: number): void {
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
 *   chunks that overlap or leave gaps, or flat file data inside it.
 */
export function layoutByReads(image: Uint8Array, readBlocks: Iterable<number>): ReadLayout {
  const fs = readErofs(image);
  const blockSize = fs.blockSize;
  const total = image.length / blockSize;
  // every extent of file data: a chunk's address and its length in blocks (a file's last chunk
  // holds only what is left of the file); identical chunks share one extent
  const extents = new Map<number, number>();
  let flatEnd = 0;
  for (const entry of fs.entries) {
    if (entry.blocks.count) flatEnd = Math.max(flatEnd, entry.blocks.start + entry.blocks.count);
    if (!entry.chunks) continue;
    const { blocks, addresses } = entry.chunks;
    addresses.forEach((address, i) => {
      if (address < 0) return;
      const length = Math.min(blocks, Math.ceil((entry.size - i * blocks * blockSize) / blockSize));
      const known = extents.get(address);
      if (known !== undefined && known !== length) {
        throw new Error(`erofs layout: ${entry.path}: chunk at block ${address} overlaps another`);
      }
      extents.set(address, length);
    });
  }
  const order = [...extents.keys()].sort((a, b) => a - b);
  if (!order.length) return { image, dataStart: total, dataBlocks: 0, readDataBlocks: 0 };
  const dataStart = order[0]!;
  if (flatEnd > dataStart) {
    throw new Error('erofs layout: flat file data inside the data area');
  }
  let end = dataStart;
  for (const address of order) {
    if (address !== end) throw new Error(`erofs layout: data does not continue at block ${end}`);
    end += extents.get(address)!;
  }
  if (end > total) throw new Error('erofs layout: data runs past the end of the image');
  const read = new Set(readBlocks);
  /**
   * Whether the start read any block of an extent.
   *
   * @param address - The extent's first block.
   * @returns True when it did.
   */
  const hot = (address: number) => {
    for (let b = address; b < address + extents.get(address)!; b++) if (read.has(b)) return true;
    return false;
  };
  const first = order.filter(hot);
  const rest = order.filter((a) => !hot(a));
  const moved = new Map<number, number>();
  const out = image.slice();
  let next = dataStart;
  for (const address of [...first, ...rest]) {
    const length = extents.get(address)!;
    out.set(image.subarray(address * blockSize, (address + length) * blockSize), next * blockSize);
    moved.set(address, next);
    next += length;
  }
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const entry of fs.entries) {
    entry.chunks?.addresses.forEach((address, i) => {
      if (address >= 0) view.setUint32(entry.chunks!.addressAt[i]!, moved.get(address)!, true);
    });
  }
  writeSuperChecksum(view, blockSize);
  return {
    image: out,
    dataStart,
    dataBlocks: end - dataStart,
    readDataBlocks: first.reduce((n, a) => n + extents.get(a)!, 0),
  };
}
