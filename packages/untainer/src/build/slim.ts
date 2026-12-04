import { UntainerError } from '../core/errors.ts';
import type { ErofsImage } from '../types/erofs.ts';
import type { LayerIndex } from '../types/pack.ts';

/**
 * The regular file each data block of an image belongs to; blocks of metadata (the superblock,
 * inodes and their inline tails, xattrs, directories, symlinks) are not in it.
 *
 * @param image - The image.
 * @returns File paths by block.
 */
export function fileBlocks(image: ErofsImage): Map<number, string> {
  const owner = new Map<number, string>();
  for (const e of image.entries) {
    if (e.type !== 'file') continue;
    for (let b = 0; b < e.blocks.count; b++) owner.set(e.blocks.start + b, e.path);
    const chunks = e.chunks;
    chunks?.addresses.forEach((address, i) => {
      if (address < 0) return;
      const left = Math.ceil((e.size - i * chunks.blocks * image.blockSize) / image.blockSize);
      for (let k = 0; k < Math.min(chunks.blocks, left); k++) owner.set(address + k, e.path);
    });
  }
  return owner;
}

/**
 * Which chunks of a layer `--slim` removes: chunks that hold only file data, which the start did
 * not read and no kept path needs. Chunks with any metadata stay, so the tree, its attributes and
 * the small files kept inline in it are all still there; only the content of files the start
 * never read goes.
 *
 * @param image - The layer's erofs image.
 * @param index - The layer's index.
 * @param read - The chunks the start read, by index.
 * @param keep - Paths to keep whole, absolute; a directory keeps everything below it.
 * @returns The chunks to remove, by index, ascending.
 * @throws {UntainerError} `ERR_SLIM` for a kept path the image does not have.
 */
export function slimChunks(
  image: ErofsImage,
  index: LayerIndex,
  read: ReadonlySet<number>,
  keep: readonly string[],
): number[] {
  const owner = fileBlocks(image);
  const perChunk = index.chunkSize / image.blockSize;
  const kept = new Set(read);
  for (const path of keep) {
    const p = path.replace(/^\/+|\/+$/g, '');
    const matched = image.entries.filter(
      (e) => e.path === p || (p === '' ? true : e.path.startsWith(`${p}/`)),
    );
    if (!matched.length) {
      throw new UntainerError('ERR_SLIM', `--keep ${path}: the image has no such path`);
    }
    const paths = new Set(matched.filter((e) => e.type === 'file').map((e) => e.path));
    for (const [block, file] of owner) {
      if (paths.has(file)) kept.add(Math.floor(block / perChunk));
    }
  }
  const removed: number[] = [];
  index.chunks.forEach((hash, i) => {
    if (!hash || kept.has(i)) return;
    // a chunk with any block that is not file data (or past the end of the image) stays
    for (let b = i * perChunk; b < (i + 1) * perChunk; b++) if (!owner.has(b)) return;
    removed.push(i);
  });
  return removed;
}
