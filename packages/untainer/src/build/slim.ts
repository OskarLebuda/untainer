import { UntainerError } from '../core/errors.ts';
import type { ErofsImage } from '../types/erofs.ts';
import type { SlimMode } from '../types/build.ts';
import type { LayerIndex } from '../types/pack.ts';

/**
 * The regular files each data block of an image belongs to: more than one where mkfs.erofs
 * shares a chunk between files with the same content. Blocks of metadata (the superblock, inodes
 * and their inline tails, xattrs, directories, symlinks) are not in it.
 *
 * @param image - The image.
 * @returns File paths by block.
 */
export function fileBlocks(image: ErofsImage): Map<number, string[]> {
  const owner = new Map<number, string[]>();
  /**
   * Record that a block holds data of a file.
   *
   * @param block - The block.
   * @param path - The file.
   * @returns Nothing.
   */
  const own = (block: number, path: string) => {
    const files = owner.get(block);
    if (!files) owner.set(block, [path]);
    else if (!files.includes(path)) files.push(path);
  };
  for (const e of image.entries) {
    if (e.type !== 'file') continue;
    for (let b = 0; b < e.blocks.count; b++) own(e.blocks.start + b, e.path);
    const chunks = e.chunks;
    chunks?.addresses.forEach((address, i) => {
      if (address < 0) return;
      const left = Math.ceil((e.size - i * chunks.blocks * image.blockSize) / image.blockSize);
      for (let k = 0; k < Math.min(chunks.blocks, left); k++) own(address + k, e.path);
    });
  }
  return owner;
}

/**
 * Which chunks of a layer `--slim` removes: chunks that hold only file data no kept path needs.
 * Chunks with any metadata stay, so the tree, its attributes and the small files kept inline in
 * it are all still there.
 *
 * - `files` (the default): every file the start read a block of is kept whole, so the image can
 *   still do with those files what the start did not (other code of a binary, other parts of a
 *   library). Only files the start never touched go.
 * - `chunks`: only the chunks the start read are kept; files it read in part lose the rest. The
 *   image can then do what the start did and little else.
 *
 * @param image - The layer's erofs image.
 * @param index - The layer's index.
 * @param read - The chunks the start read, by index.
 * @param readBlocks - The blocks the start read; without them, `files` counts a file as read
 *   when a chunk it has data in was (which keeps more).
 * @param keep - Paths to keep whole, absolute; a directory keeps everything below it.
 * @param mode - `files` or `chunks`.
 * @returns The chunks to remove, by index, ascending.
 * @throws {UntainerError} `ERR_SLIM` for a kept path the image does not have.
 */
export function slimChunks(
  image: ErofsImage,
  index: LayerIndex,
  read: ReadonlySet<number>,
  readBlocks: ReadonlySet<number> | undefined,
  keep: readonly string[],
  mode: SlimMode = 'files',
): number[] {
  const owner = fileBlocks(image);
  const perChunk = index.chunkSize / image.blockSize;
  const kept = new Set(read);
  if (mode === 'files') {
    // every file the start touched, whole
    const touched = new Set<string>();
    for (const [block, files] of owner) {
      if (readBlocks ? readBlocks.has(block) : read.has(Math.floor(block / perChunk))) {
        for (const f of files) touched.add(f);
      }
    }
    for (const [block, files] of owner) {
      if (files.some((f) => touched.has(f))) kept.add(Math.floor(block / perChunk));
    }
  }
  for (const path of keep) {
    const p = path.replace(/^\/+|\/+$/g, '');
    const matched = image.entries.filter(
      (e) => e.path === p || (p === '' ? true : e.path.startsWith(`${p}/`)),
    );
    if (!matched.length) {
      throw new UntainerError('ERR_SLIM', `--keep ${path}: the image has no such path`);
    }
    const paths = new Set(matched.filter((e) => e.type === 'file').map((e) => e.path));
    for (const [block, files] of owner) {
      if (files.some((f) => paths.has(f))) kept.add(Math.floor(block / perChunk));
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
