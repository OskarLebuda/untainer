import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import type { LayerIndex, PackedLayer } from '../types/pack.ts';

/** Default chunk size: 256 KiB. */
export const DEFAULT_CHUNK_SIZE = 256 * 1024;

/** Default zstd level: zstd's own default, fast to build. */
export const DEFAULT_ZSTD_LEVEL = 3;

/**
 * Cut a layer's erofs image into fixed-size chunks and write them into an image directory:
 * each chunk compressed with zstd as `chunks/<h0h1>/<hash>.zst`, where the hash is the SHA-256 of
 * the uncompressed chunk, plus the layer index `layers/<digest hex>.json`. Chunks of only zeros
 * are not written. A chunk that already exists (shared with another layer or image) is kept.
 *
 * @param image - Path of the erofs image.
 * @param outDir - The image directory.
 * @param chunkSize - Bytes per chunk.
 * @param level - zstd level, 1 to 22.
 * @returns The layer's digest and sizes.
 * @throws {Error} When a file cannot be read or written.
 */
export async function packLayer(
  image: string,
  outDir: string,
  chunkSize = DEFAULT_CHUNK_SIZE,
  level = DEFAULT_ZSTD_LEVEL,
): Promise<PackedLayer> {
  const whole = createHash('sha256');
  const index: LayerIndex = { chunkSize, chunks: [] };
  let size = 0;
  let chunks = 0;
  let compressedBytes = 0;
  for await (const chunk of fixedChunks(
    createReadStream(image, { highWaterMark: chunkSize }),
    chunkSize,
  )) {
    whole.update(chunk);
    size += chunk.length;
    if (chunk.every((b) => b === 0)) {
      index.chunks.push(null);
      continue;
    }
    const hash = createHash('sha256').update(chunk).digest('hex');
    index.chunks.push(hash);
    chunks++;
    const compressed = zstdCompressSync(chunk, {
      params: { [constants.ZSTD_c_compressionLevel]: level },
    });
    compressedBytes += compressed.length;
    const dir = join(outDir, 'chunks', hash.slice(0, 2));
    const path = join(dir, `${hash}.zst`);
    if (
      await stat(path).then(
        () => false,
        () => true,
      )
    ) {
      await mkdir(dir, { recursive: true });
      await writeFile(path, compressed);
    }
  }
  const digest = `sha256:${whole.digest('hex')}`;
  await mkdir(join(outDir, 'layers'), { recursive: true });
  await writeFile(join(outDir, 'layers', `${digest.slice(7)}.json`), `${JSON.stringify(index)}\n`);
  return { digest, size, chunks, compressedBytes };
}

/**
 * Re-cut a byte stream into pieces of exactly `size` bytes (the last one may be shorter).
 *
 * @param stream - Any byte stream.
 * @param size - Bytes per piece.
 * @returns An async iterator over the pieces.
 * @yields Each piece, as a fresh array.
 */
async function* fixedChunks(
  stream: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  let buffer = new Uint8Array(size);
  let filled = 0;
  for await (const data of stream) {
    let at = 0;
    while (at < data.length) {
      const take = Math.min(size - filled, data.length - at);
      buffer.set(data.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === size) {
        yield buffer;
        buffer = new Uint8Array(size);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield buffer.subarray(0, filled);
}
