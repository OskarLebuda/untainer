// The Node entry of `untainer`.
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UntainerError } from './core/errors.ts';
import { parseManifest } from './core/manifest.ts';
import type { Runtime } from './runtime/runtime.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { Image } from './types/image.ts';
import type { LayerSource } from './types/layer.ts';
import type { Platform, RuntimeOptions } from './types/runtime.ts';

export * from './shared.ts';

const platform: Platform = { helper };

/**
 * Boot a VM and return a runtime for containers in it.
 *
 * @param options - Images to know up front, memory, network, logging.
 * @returns The runtime.
 * @throws {UntainerError} `ERR_VM` when the VM cannot boot, `ERR_MANIFEST` for an image whose
 *   layer sources do not match its manifest.
 * @example
 * import { createRuntime, unstable_loadImageDir } from 'untainer';
 * const rt = await createRuntime({ images: [unstable_loadImageDir('./images/hello')] });
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  return createRuntimeWith(platform, options);
}

/**
 * Load an image from a local directory that holds `manifest.json` and one uncompressed erofs
 * file per layer in `layers/<hex>.erofs`. Unstable: a stopgap until images are built and served
 * as chunks. The layer files stay open and are read lazily.
 *
 * @param dir - The image directory.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or a layer file is missing,
 *   `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid.
 */
export async function unstable_loadImageDir(dir: string): Promise<Image> {
  let manifestText: string;
  try {
    manifestText = await readFile(join(dir, 'manifest.json'), 'utf8');
  } catch (error) {
    throw new UntainerError(
      'ERR_IMAGE_NOT_FOUND',
      `no image at ${dir}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const manifest = parseManifest(JSON.parse(manifestText));
  const layers = await Promise.all(
    manifest.layers.map((layer) =>
      fileLayer(join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.erofs`)),
    ),
  );
  return { manifest, layers };
}

/**
 * Read the guest helper binary that ships next to the package's `dist/` directory.
 *
 * @returns The bytes of `guest/unc-helper.aarch64`.
 * @throws {Error} When the file cannot be read, as `readFile()` does.
 */
async function helper(): Promise<Uint8Array> {
  return new Uint8Array(await readFile(new URL('../guest/unc-helper.aarch64', import.meta.url)));
}

/**
 * Serve a layer from a file, reading only the ranges the guest asks for.
 *
 * @param path - The erofs file.
 * @returns A layer source over the open file; `close()` closes it.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the file cannot be opened.
 */
async function fileLayer(path: string): Promise<LayerSource> {
  const handle = await open(path, 'r').catch((error: Error) => {
    throw new UntainerError('ERR_IMAGE_NOT_FOUND', `missing layer file ${path}: ${error.message}`, {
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
