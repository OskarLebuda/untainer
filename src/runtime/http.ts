import { UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import type {
  ChunkDecoder,
  ChunkSource,
  ChunkStore,
  FetchActivity,
  LoadImageOptions,
} from '../types/chunks.ts';
import type { Image } from '../types/image.ts';
import type { LayerRef, SnapshotInfo } from '../types/manifest.ts';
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
      const res = await request(
        fetcher,
        url,
        requestHeaders(url, origin, options),
        signal,
        'ERR_FETCH',
      );
      if (!res.body) throw fetchError('ERR_FETCH', url, res.status, 'no body');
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
  const raw = httpSource(base, options);
  // the chunks reads fetch: work in the background (the snapshot, for 'auto') gives way to them
  const activity = fetchActivity();
  const source: ChunkSource = {
    ...raw,
    fetchChunk: (layer, hash, signal) => activity.track(raw.fetchChunk(layer, hash, signal)),
  };
  const indexes: LayerIndex[] = [];
  const layers = await Promise.all(
    manifest.layers.map(async (layer, i) => {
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
      indexes[i] = index;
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
    ...(manifest.snapshot
      ? snapshotOf(manifest.snapshot, base, decoder, options, activity, (signal) =>
          fetchChunks(
            (manifest.snapshot!.chunks ?? []).flatMap((list, i) =>
              list.flatMap((c) => {
                const hash = indexes[i]?.chunks[c];
                return hash ? [{ layer: manifest.layers[i]!, hash }] : [];
              }),
            ),
            raw,
            options.store,
            activity,
            signal,
          ),
        )
      : {}),
  };
}

/**
 * How long no chunk may have been fetched for a read before work in the background takes its
 * next piece: a guest that misses one chunk tends to miss the next one soon after.
 */
const BACKGROUND_QUIET_MS = 300;
/** The piece of the snapshot's file one background request takes, so that it gives way soon. */
const BACKGROUND_PIECE = 256 * 1024;

/**
 * Count the fetches for reads, and wait for a quiet moment between them.
 *
 * @returns The activity.
 */
function fetchActivity(): FetchActivity {
  let active = 0;
  let last = 0;
  return {
    async track(fetching) {
      active++;
      try {
        return await fetching;
      } finally {
        active--;
        last = Date.now();
      }
    },
    async idle(quietMs, signal) {
      for (;;) {
        signal?.throwIfAborted();
        const left = active > 0 ? quietMs : last + quietMs - Date.now();
        if (left <= 0) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(left, 50)));
      }
    },
  };
}

/**
 * Fetch chunks into the store, those it does not have, one at a time and each only when the
 * reads' fetches are quiet; each is checked when a read takes it from there, as any stored chunk.
 *
 * @param chunks - The chunks, with their layers.
 * @param source - Fetches them (not counted as reads).
 * @param store - Keeps them.
 * @param activity - The reads' fetches, to give way to.
 * @param signal - Stops the fetches; what is stored stays.
 * @returns How many were fetched.
 * @throws {UntainerError} `ERR_FETCH` for a chunk that cannot be fetched, and what `put()` throws.
 */
async function fetchChunks(
  chunks: ReadonlyArray<{ layer: LayerRef; hash: string }>,
  source: ChunkSource,
  store: ChunkStore | undefined,
  activity: FetchActivity,
  signal?: AbortSignal,
): Promise<number> {
  if (!store) return 0;
  let fetched = 0;
  for (const { layer, hash } of chunks) {
    if (await store.has(hash).catch(() => false)) continue;
    await activity.idle(BACKGROUND_QUIET_MS, signal);
    await store.put(hash, await source.fetchChunk(layer, hash, signal));
    fetched++;
  }
  return fetched;
}

/**
 * Fetch a file in the background, in pieces of `BACKGROUND_PIECE` (range requests), each only
 * when the reads' fetches are quiet, so that it does not take the link from them. A server that
 * answers a range with the whole file gives it at once; a first range that fails is asked for
 * again as the whole file.
 *
 * @param url - The file.
 * @param size - Its size, from the manifest.
 * @param headers - Request headers.
 * @param fetcher - fetch.
 * @param activity - The reads' fetches, to give way to.
 * @param signal - Stops it; nothing is returned then.
 * @returns The file's bytes.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when a piece cannot be fetched.
 */
async function fetchInPieces(
  url: URL,
  size: number,
  headers: Record<string, string>,
  fetcher: typeof fetch,
  activity: FetchActivity,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const file = new Uint8Array(size);
  for (let at = 0; at < size;) {
    await activity.idle(BACKGROUND_QUIET_MS, signal);
    const end = Math.min(at + BACKGROUND_PIECE, size) - 1;
    let res: Response;
    try {
      res = await request(
        fetcher,
        url,
        { ...headers, range: `bytes=${at}-${end}` },
        signal,
        'ERR_IMAGE_NOT_FOUND',
      );
    } catch (error) {
      // a host or a browser that refuses the first range gets one plain request instead
      if (at > 0 || signal?.aborted) throw error;
      return get(fetcher, url, headers, signal);
    }
    const piece = new Uint8Array(await res.arrayBuffer());
    if (res.status !== 206) return piece;
    if (piece.length !== end - at + 1) {
      throw fetchError(
        'ERR_IMAGE_NOT_FOUND',
        url,
        res.status,
        `${piece.length} bytes for a range of ${end - at + 1}`,
      );
    }
    file.set(piece, at);
    at = end + 1;
  }
  return file;
}

/**
 * The snapshot methods of an image over HTTP. The snapshot's file is kept in the store as it
 * came (compressed), under `snapshot-<sha256>`, like a chunk: a later start reads it from there,
 * checked against its hash after decompression, and fetches it again when the copy is damaged.
 *
 * @param info - The manifest's `snapshot`.
 * @param base - The image's base URL.
 * @param decoder - Decompresses and checks it.
 * @param options - Store, headers, fetch.
 * @param activity - The reads' fetches, which `fetchSnapshot()` gives way to.
 * @param fetchResumeChunks - Fetches the chunks a resume reads (`snapshot.chunks`) into the store.
 * @returns `snapshot()`, `snapshotStored()` and `fetchSnapshot()` of the image.
 */
function snapshotOf(
  info: SnapshotInfo,
  base: URL,
  decoder: ChunkDecoder,
  options: LoadImageOptions,
  activity: FetchActivity,
  fetchResumeChunks: (signal?: AbortSignal) => Promise<number>,
): Pick<Image, 'snapshot' | 'snapshotStored' | 'fetchSnapshot'> {
  const { store } = options;
  const key = `snapshot-${info.sha256}`;
  const where = new URL(info.file, base);
  // the store's copy failed its check: it is replaced, not trusted because it is there
  let damaged = false;
  /**
   * Fetch the snapshot's file.
   *
   * @param signal - Aborts the fetch.
   * @returns The compressed bytes.
   */
  const fetchFile = (signal?: AbortSignal) =>
    get(
      options.fetch ?? globalThis.fetch,
      where,
      requestHeaders(where, base.origin, options),
      signal,
    );
  /**
   * Decompress and check the file.
   *
   * @param file - The compressed bytes; the decoder may take their buffer.
   * @returns The snapshot, and the compressed bytes as the decoder handed them back.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when it does not decompress or does not match.
   */
  const decode = async (file: Uint8Array) => {
    const { out, written, compressed } = await decoder.decode(
      file,
      info.sha256,
      new Uint8Array(info.size),
    );
    return { snapshot: out.subarray(0, written), compressed };
  };
  return {
    async snapshot(opts = {}) {
      const stored = await store?.get(key).catch(() => undefined);
      if (stored) {
        try {
          return (await decode(stored)).snapshot;
        } catch (error) {
          // the store's copy is damaged: fetch it again, and replace it
          if ((error as UntainerError).code !== 'ERR_CHUNK_HASH') throw error;
          damaged = true;
          if (opts.fetch === false) throw error;
        }
      }
      if (opts.fetch === false) {
        throw new UntainerError('ERR_IMAGE_NOT_FOUND', `${where} is not in the store`);
      }
      const { snapshot, compressed } = await decode(await fetchFile());
      damaged = false;
      void store?.put(key, compressed).catch(() => {});
      return snapshot;
    },
    async snapshotStored() {
      return (await store?.has(key).catch(() => false)) ?? false;
    },
    async fetchSnapshot(signal) {
      if (!store) return false;
      let stored = false;
      if (damaged || !(await store.has(key).catch(() => false))) {
        // kept as it came: checked when a start reads it, as a stored chunk is
        await store.put(
          key,
          await fetchInPieces(
            where,
            info.bytes,
            requestHeaders(where, base.origin, options),
            options.fetch ?? globalThis.fetch,
            activity,
            signal,
          ),
        );
        damaged = false;
        stored = true;
      }
      // then what a resume reads that a cold start did not (stopped, the snapshot stays stored)
      return (await fetchResumeChunks(signal)) > 0 || stored;
    },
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

/** How long to wait before the second and the third try of a request that failed for a while. */
const RETRY_DELAYS_MS = [250, 1000];

/** What jsDelivr answers (403) for a file of a GitHub repository larger than it serves at one ref. */
const JSDELIVR_LIMIT = /Package size exceeded the configured limit/;

/**
 * An `UntainerError` for a request that failed, with its URL and status for whoever reports it,
 * and what to do when the host says why.
 *
 * @param code - `ERR_FETCH` or `ERR_IMAGE_NOT_FOUND`.
 * @param url - The request's URL.
 * @param status - The response's status, if there was a response.
 * @param reason - The response's text, or the request's error message.
 * @param cause - The error that failed the request.
 * @returns The error.
 */
function fetchError(
  code: 'ERR_IMAGE_NOT_FOUND' | 'ERR_FETCH',
  url: URL,
  status: number | undefined,
  reason: string,
  cause?: unknown,
): UntainerError {
  let message = `cannot fetch ${url}: ${status ? `HTTP ${status}` : reason}`;
  if (status && JSDELIVR_LIMIT.test(reason)) {
    message +=
      ' (jsDelivr: "Package size exceeded the configured limit of 50 MB"; it serves a GitHub ' +
      'repository only up to 50 MB at one ref. Serve the image from GitHub (gh:), GitHub Pages ' +
      '(gh-pages:) or a host of your own.)';
  }
  return Object.assign(new UntainerError(code, message, { cause }), {
    url: String(url),
    ...(status ? { status } : {}),
  });
}

/**
 * GET a URL, trying again a failure that may pass: an error of the request itself (a dropped
 * connection), a 5xx, a 429, and jsDelivr's 403 for a repository over its size limit, which it
 * answers with 200 a while later. Up to 3 tries, 250 ms and 1 s apart.
 *
 * @param fetcher - fetch.
 * @param url - What to get.
 * @param headers - Request headers.
 * @param signal - Aborts the request (and stops trying).
 * @param code - The error code for a failure.
 * @returns The response, with a 2xx status.
 * @throws {UntainerError} `code` with `url` and `status` once the tries are used up, or at once
 *   for a failure that does not pass (a 404).
 */
export async function request(
  fetcher: typeof fetch,
  url: URL,
  headers: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
  code: 'ERR_IMAGE_NOT_FOUND' | 'ERR_FETCH',
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let failure: UntainerError;
    let transient: boolean;
    try {
      const res = await fetcher(url, { headers, signal });
      if (res.ok) return res;
      const reason = res.status === 403 ? await res.text().catch(() => '') : '';
      if (res.status !== 403) await res.body?.cancel().catch(() => {});
      failure = fetchError(code, url, res.status, reason);
      transient = res.status >= 500 || res.status === 429 || JSDELIVR_LIMIT.test(reason);
    } catch (error) {
      if (signal?.aborted) throw error;
      failure = fetchError(code, url, undefined, (error as Error).message, error);
      transient = true;
    }
    const wait = RETRY_DELAYS_MS[attempt];
    if (!transient || wait === undefined) throw failure;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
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
 * @throws {UntainerError} `code` for any status but 2xx, or a failed request, after `request()`'s
 *   tries.
 */
async function get(
  fetcher: typeof fetch,
  url: URL,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  code: 'ERR_IMAGE_NOT_FOUND' | 'ERR_FETCH' = 'ERR_IMAGE_NOT_FOUND',
): Promise<Uint8Array> {
  const res = await request(fetcher, url, headers, signal, code);
  return new Uint8Array(await res.arrayBuffer());
}
