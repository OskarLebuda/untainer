import { UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import type { ChunkDecoder, ChunkSource, LoadImageOptions } from '../types/chunks.ts';
import type { Image } from '../types/image.ts';
import type { LayerIndex } from '../types/pack.ts';
import { fetchBoot } from './boot.ts';
import { chunkedLayer } from './chunked.ts';
import { eitherChunks, prefetchChunks } from './prefetch.ts';
import { removedFilesOf } from './removed.ts';

/**
 * A chunk source over HTTP: `<base>chunks/<h0h1>/<hash>.zst`, where the base is the layer's
 * `url` when it has one.
 *
 * @param base - The image's base URL (the directory of `manifest.json`).
 * @param options - Headers for every request, and a replacement for the global fetch.
 * @returns The source.
 * @example
 * const source = httpSource('https://cdn.example/postgres-17/');
 */
export function httpSource(
  base: string | URL,
  options: Pick<LoadImageOptions, 'headers' | 'fetch' | 'auth'> = {},
): ChunkSource {
  const fetcher = options.fetch ?? globalThis.fetch;
  const origin = directory(base).origin;
  return {
    async fetchChunk(layer, hash, signal) {
      const url = new URL(`chunks/${hash.slice(0, 2)}/${hash}.zst`, directory(layer.url ?? base));
      return get(fetcher, url, requestHeaders(url, origin, options), signal, 'ERR_FETCH');
    },
    async fetchBootPart(layer, hash, signal) {
      const url = new URL(`boot/${hash}.bin`, directory(layer.url ?? base));
      let res: Response;
      try {
        res = await fetcher(url, { headers: requestHeaders(url, origin, options), signal });
      } catch (error) {
        throw new UntainerError('ERR_FETCH', `cannot fetch ${url}: ${(error as Error).message}`, {
          cause: error,
        });
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new UntainerError('ERR_FETCH', `cannot fetch ${url}: HTTP ${res.status}`);
      }
      return res.body as ReadableStream<Uint8Array>;
    },
  };
}

/**
 * Load an image over HTTP: its manifest (always fetched, it is the one file that changes) and
 * its layer indexes (from the store when it has them), with chunks fetched as the guest reads
 * them.
 *
 * @param url - The image's base URL, or the URL of its `manifest.json`.
 * @param decoder - Decompresses and verifies chunks.
 * @param options - Store, cache, headers, fetch.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or an index cannot be fetched,
 *   `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid.
 */
export async function fetchImage(
  url: string | URL,
  decoder: ChunkDecoder,
  options: LoadImageOptions = {},
): Promise<Image> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const base = directory(String(url).replace(/manifest\.json$/, ''));
  /**
   * UTF-8 text of a response.
   *
   * @param bytes - The body.
   * @returns Its text.
   */
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const manifestUrl = new URL('manifest.json', base);
  const manifest = parseManifest(
    JSON.parse(
      text(await get(fetcher, manifestUrl, requestHeaders(manifestUrl, base.origin, options))),
    ),
  );
  const source = httpSource(base, options);
  const layers = await Promise.all(
    manifest.layers.map(async (layer) => {
      const hex = layer.digest.slice('sha256:'.length);
      const key = `index-${hex}`;
      const stored = await options.store?.get(key).catch(() => undefined);
      let index = stored && parseIndex(text(stored));
      if (!index) {
        const where = new URL(`layers/${hex}.json`, directory(layer.url ?? base));
        const bytes = await get(fetcher, where, requestHeaders(where, base.origin, options));
        index = parseIndex(text(bytes));
        if (!index) throw new UntainerError('ERR_MANIFEST', `${where} is not a layer index`);
        void options.store?.put(key, bytes).catch(() => {});
      }
      return chunkedLayer({
        layer,
        index,
        source,
        decoder,
        store: options.store,
        cache: options.cache,
        // fetched now, before the guest reads anything: the parts are on their way when it does
        boot: eitherChunks(
          layer.boot ? fetchBoot(layer, source, options.store) : undefined,
          layer.prefetch
            ? prefetchChunks(
                layer,
                layer.prefetch.flatMap((i) => (index.chunks[i] ? [index.chunks[i]!] : [])),
                source,
                options.store,
              )
            : undefined,
        ),
      });
    }),
  );
  return {
    manifest,
    layers,
    removedFiles: removedFilesOf(manifest, (layer, hash) => {
      const where = new URL(`slim/${hash}.json`, directory(layer.url ?? base));
      return get(fetcher, where, requestHeaders(where, base.origin, options));
    }),
  };
}

/**
 * The headers of one request: the given ones, and the token of `auth` only for the image's own
 * origin, so that a manifest that points a layer at another host does not get the token sent
 * there.
 *
 * @param url - The request's URL.
 * @param origin - The origin of the image's base URL.
 * @param options - Headers and auth.
 * @returns The headers.
 */
function requestHeaders(
  url: URL,
  origin: string,
  options: Pick<LoadImageOptions, 'headers' | 'auth'>,
): Record<string, string> {
  return {
    ...options.headers,
    ...(options.auth && url.origin === origin
      ? { authorization: `token ${options.auth.token}` }
      : {}),
  };
}

/**
 * Read a layer index, or nothing when the text is not one (a damaged or half-written copy).
 *
 * @param text - The index's JSON.
 * @returns The index, or undefined.
 */
function parseIndex(text: string): LayerIndex | undefined {
  try {
    const index = JSON.parse(text) as LayerIndex;
    return Number.isInteger(index?.chunkSize) && Array.isArray(index.chunks) ? index : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A URL that ends with a slash, so that relative paths resolve inside it.
 *
 * @param url - A directory URL, with or without the slash.
 * @returns The URL with the slash.
 */
function directory(url: string | URL): URL {
  const s = String(url);
  return new URL(s.endsWith('/') ? s : `${s}/`);
}

/**
 * GET a URL and return its body.
 *
 * @param fetcher - fetch.
 * @param url - What to get.
 * @param headers - Request headers.
 * @param signal - Aborts the request.
 * @param code - The error code for a failure: `ERR_IMAGE_NOT_FOUND` for the image's own files,
 *   `ERR_FETCH` for chunks.
 * @returns The body.
 * @throws {UntainerError} `code` for any status but 200, or a failed request.
 */
async function get(
  fetcher: typeof fetch,
  url: URL,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  code: 'ERR_IMAGE_NOT_FOUND' | 'ERR_FETCH' = 'ERR_IMAGE_NOT_FOUND',
): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetcher(url, { headers, signal });
  } catch (error) {
    throw new UntainerError(code, `cannot fetch ${url}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new UntainerError(code, `cannot fetch ${url}: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}
