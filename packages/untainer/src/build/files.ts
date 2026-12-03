import { open } from 'node:fs/promises';
import { UntainerError } from '../core/errors.ts';
import type { LayerSource } from '../types/layer.ts';

/**
 * Serve a file to the guest as a layer source, reading only the ranges the guest asks for.
 *
 * @param path - The file.
 * @returns A source over the open file; `close()` closes it.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the file cannot be opened.
 */
export async function fileSource(path: string): Promise<LayerSource> {
  const handle = await open(path, 'r').catch((error: Error) => {
    throw new UntainerError('ERR_IMAGE_NOT_FOUND', `cannot open ${path}: ${error.message}`, {
      cause: error,
    });
  });
  const { size } = await handle.stat();
  return {
    size,
    async read(offset, length) {
      const buffer = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      let done = 0;
      while (done < buffer.length) {
        const { bytesRead } = await handle.read(buffer, done, buffer.length - done, offset + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return buffer.subarray(0, done);
    },
    close: () => handle.close(),
  };
}
