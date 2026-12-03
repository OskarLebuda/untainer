// The Node entry of `untainer`.
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { UntainerError } from './core/errors.ts';
import { parseManifest } from './core/manifest.ts';
import type { Runtime } from './runtime/runtime.ts';
import { chunkedLayer } from './runtime/chunked.ts';
import { fetchImage } from './runtime/http.ts';
import { resolveReference } from './runtime/resolvers.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { ChunkDecoder, ChunkSource, ChunkStore, LoadImageOptions } from './types/chunks.ts';
import type { Image } from './types/image.ts';
import type { LayerIndex } from './types/pack.ts';
import type { Platform, RuntimeOptions } from './types/runtime.ts';

export * from './shared.ts';

const platform: Platform = { helper, loadImage: (ref, resolvers) => loadImage(ref, { resolvers }) };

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
 * Load an image: from a local image directory, as `untainer build` writes it (`manifest.json`,
 * `layers/<hex>.json` and `chunks/`), or over HTTP from a URL. Chunks are read only when the
 * guest touches them. Over HTTP, fetched chunks and layer indexes are kept in a store, by
 * default in the cache directory, so a second start fetches only the manifest.
 *
 * @param location - The image directory (or `file:` URL), an `http:` or `https:` URL of the
 *   image's directory or of its `manifest.json`, or a reference such as `gh:user/repo/path#v1`
 *   (see `resolveReference()`).
 * @param options - Store, cache of decompressed chunks, and for URLs headers and fetch.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or a layer index is missing,
 *   `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid.
 * @example
 * const local = await loadImage('./dist/postgres-17-alpine');
 * const remote = await loadImage('https://cdn.example/postgres-17-alpine/');
 */
export async function loadImage(location: string, options: LoadImageOptions = {}): Promise<Image> {
  const resolved = location.startsWith('file:')
    ? undefined
    : await resolveReference(location, options.resolvers);
  if (resolved) {
    return fetchImage(resolved.baseUrl, nodeDecoder, {
      ...options,
      headers: { ...resolved.headers, ...options.headers },
      store: options.store ?? dirStore(join(cacheDir(), 'chunks')),
    });
  }
  const dir = location.startsWith('file:') ? fileURLToPath(location) : location;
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
        decoder: nodeDecoder,
        store: options.store,
        cache: options.cache,
      });
    }),
  );
  return { manifest, layers };
}

/**
 * A chunk store in a directory: one file per key, in subdirectories named after the key's
 * first two characters. Writes go through a temporary file, so a reader never sees half a chunk.
 *
 * @param dir - The directory; created when needed.
 * @returns The store.
 * @example
 * const image = await loadImage('https://cdn.example/app/', { store: dirStore('./chunks') });
 */
export function dirStore(dir: string): ChunkStore {
  /**
   * The file of a key.
   *
   * @param key - The key.
   * @returns Its path.
   */
  const path = (key: string) => join(dir, key.slice(0, 2), key);
  return {
    async get(key) {
      return readFile(path(key)).then(
        (b) => new Uint8Array(b),
        () => undefined,
      );
    },
    async put(key, data) {
      const file = path(key);
      await mkdir(join(dir, key.slice(0, 2)), { recursive: true });
      const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(temp, data);
      await rename(temp, file);
    },
    async has(key) {
      return access(path(key)).then(
        () => true,
        () => false,
      );
    },
  };
}

/** Decompresses chunks with Node's zstd and checks them with its SHA-256. */
const nodeDecoder: ChunkDecoder = {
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

/**
 * The directory untainer caches into: `$XDG_CACHE_HOME/untainer`, or ~/.cache/untainer.
 *
 * @returns The directory.
 */
function cacheDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'untainer');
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
