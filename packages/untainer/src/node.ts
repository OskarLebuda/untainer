// The Node entry of `untainer`.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UntainerError } from './core/errors.ts';
import { parseManifest } from './core/manifest.ts';
import { fileSource } from './build/files.ts';
import type { Runtime } from './runtime/runtime.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { Image } from './types/image.ts';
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
      fileSource(join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.erofs`)),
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
