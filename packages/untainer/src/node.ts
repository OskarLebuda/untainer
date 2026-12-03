// The Node entry of `untainer`.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { UntainerError } from './core/errors.ts';
import { parseManifest } from './core/manifest.ts';
import type { Runtime } from './runtime/runtime.ts';
import { chunkedLayer } from './runtime/chunked.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { ChunkSource } from './types/chunks.ts';
import type { Image } from './types/image.ts';
import type { LayerIndex } from './types/pack.ts';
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
 * import { createRuntime, loadImage } from 'untainer';
 * const rt = await createRuntime({ images: [loadImage('./images/hello')] });
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  return createRuntimeWith(platform, options);
}

/**
 * Load an image from a local image directory, as `untainer build` writes it: `manifest.json`,
 * `layers/<hex>.json` and `chunks/`. Chunks are read from disk only when the guest touches them.
 *
 * @param dir - The image directory.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or a layer index is missing,
 *   `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid.
 */
export async function loadImage(dir: string): Promise<Image> {
  const manifest = parseManifest(JSON.parse(await readText(join(dir, 'manifest.json'), dir)));
  const source: ChunkSource = {
    fetchChunk: async (_layer, hash) =>
      new Uint8Array(await readFile(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))),
  };
  const layers = await Promise.all(
    manifest.layers.map(async (layer) => {
      const index = JSON.parse(
        await readText(join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.json`), dir),
      ) as LayerIndex;
      return chunkedLayer({
        layer,
        index,
        source,
        decompress: (b) => new Uint8Array(zstdDecompressSync(b)),
      });
    }),
  );
  return { manifest, layers };
}

/**
 * Read a text file of an image directory.
 *
 * @param path - The file.
 * @param dir - The image directory, for the error message.
 * @returns The file's text.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when it cannot be read.
 */
async function readText(path: string, dir: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw new UntainerError(
      'ERR_IMAGE_NOT_FOUND',
      `no image at ${dir} (cannot read ${path.slice(dir.length + 1)})`,
      {
        cause: error,
      },
    );
  }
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
