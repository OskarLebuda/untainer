import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { UntainerError } from '../core/errors.ts';
import type { ChunkDecoder } from '../types/chunks.ts';

/** Decompresses chunks with Node's zstd and checks them with its SHA-256. */
export const nodeDecoder: ChunkDecoder = {
  /**
   * Decompress a chunk into `out` and check its hash.
   *
   * @param compressed - The zstd-compressed chunk.
   * @param hash - The expected SHA-256, hex.
   * @param out - Where to write.
   * @returns `out`, the bytes written, and the compressed input.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when the content does not match or does not fit.
   */
  async decode(compressed, hash, out) {
    let data: Uint8Array;
    try {
      data = zstdDecompressSync(compressed, { maxOutputLength: out.length });
    } catch (error) {
      throw Object.assign(
        new UntainerError(
          'ERR_CHUNK_HASH',
          `chunk ${hash} does not decompress: ${(error as Error).message}`,
        ),
        { out },
      );
    }
    const actual = createHash('sha256').update(data).digest('hex');
    if (actual !== hash) {
      throw Object.assign(new UntainerError('ERR_CHUNK_HASH', `chunk ${hash} has hash ${actual}`), {
        out,
      });
    }
    out.set(data);
    return { out, written: data.length, compressed };
  },
};
