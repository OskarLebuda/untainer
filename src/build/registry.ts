// The OCI registry client of the build. It runs on the host only: blobs never pass through the
// guest's network.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createZstdDecompress } from 'node:zlib';
import { UntainerError } from '../core/errors.ts';
import type {
  Descriptor,
  ImageReference,
  OciImageConfig,
  RegistryOptions,
  ResolvedImage,
} from '../types/registry.ts';
import { formatReference } from './reference.ts';

const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];
const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];
const ACCEPT = [...INDEX_TYPES, ...MANIFEST_TYPES].join(', ');
const DOCKER_HUB_API = 'https://registry-1.docker.io';

/** A registry answered 429; the caller may try a mirror. */
class RateLimited extends Error {}

/**
 * Pulls images from OCI registries for linux/arm64 into a local cache. Blobs are stored once by
 * digest and verified before they enter the cache, so a second build of the same image downloads
 * nothing.
 *
 * @example
 * const registry = new RegistryClient({ cacheDir: '~/.cache/untainer' });
 * const image = await registry.resolve(parseReference('node:24-alpine'));
 * const tars = await Promise.all(image.layers.map((layer, i) => registry.layerTar(layer, image.config.rootfs.diff_ids[i])));
 */
export class RegistryClient {
  readonly #options: Required<Omit<RegistryOptions, 'credentials'>> &
    Pick<RegistryOptions, 'credentials'>;
  readonly #tokens = new Map<string, string>();

  /**
   * Create a client.
   *
   * @param options - Cache directory, Docker Hub mirrors, credentials, range settings.
   * @returns The client.
   */
  constructor(options: RegistryOptions) {
    // explicit defaults: a spread would let an option passed as undefined replace its default
    this.#options = {
      cacheDir: options.cacheDir,
      credentials: options.credentials,
      dockerHubUrl: options.dockerHubUrl ?? DOCKER_HUB_API,
      mirrors: options.mirrors ?? [],
      rangeThreshold: options.rangeThreshold ?? 16 * 1024 * 1024,
      rangeParts: options.rangeParts ?? 4,
      fetch: options.fetch ?? globalThis.fetch,
      onBytes: options.onBytes ?? (() => {}),
    };
  }

  /**
   * Find the linux/arm64 image a reference points at, and read its manifest and config.
   *
   * @param reference - A parsed reference.
   * @returns Digests, config and compressed layer descriptors.
   * @throws {UntainerError} `ERR_UNSUPPORTED` when there is no linux/arm64 variant (the message
   *   lists the platforms there are), `ERR_DIGEST` when a pinned digest or a manifest does not
   *   match, `ERR_REGISTRY` or `ERR_RATE_LIMIT` for registry failures.
   */
  async resolve(reference: ImageReference): Promise<ResolvedImage> {
    const target = reference.digest ?? reference.tag ?? 'latest';
    const top = await this.#manifest(reference, target);
    if (reference.digest && top.digest !== reference.digest) {
      throw new UntainerError(
        'ERR_DIGEST',
        `${formatReference(reference)} resolved to ${top.digest}`,
      );
    }
    let manifestDigest = top.digest;
    let manifest = top.body;
    if (INDEX_TYPES.includes(top.mediaType)) {
      const entries = (top.body.manifests ?? []) as Descriptor[];
      const arm = entries.find(
        (d) =>
          d.platform?.os === 'linux' &&
          d.platform.architecture === 'arm64' &&
          (d.platform.variant ?? 'v8') === 'v8',
      );
      if (!arm) {
        const platforms = entries
          .map((d) =>
            [d.platform?.os, d.platform?.architecture, d.platform?.variant]
              .filter(Boolean)
              .join('/'),
          )
          .join(', ');
        throw new UntainerError(
          'ERR_UNSUPPORTED',
          `${formatReference(reference)} has no linux/arm64 image (it has: ${platforms || 'none'})`,
        );
      }
      const single = await this.#manifest(reference, arm.digest);
      if (single.digest !== arm.digest) {
        throw new UntainerError(
          'ERR_DIGEST',
          `manifest ${arm.digest} came back as ${single.digest}`,
        );
      }
      manifestDigest = arm.digest;
      manifest = single.body;
    }
    const configDescriptor = manifest.config as Descriptor;
    const config = JSON.parse(
      new TextDecoder().decode(await this.#readBlob(reference, configDescriptor)),
    ) as OciImageConfig & { architecture?: string; os?: string };
    if (
      !INDEX_TYPES.includes(top.mediaType) &&
      (config.architecture !== 'arm64' || config.os !== 'linux')
    ) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `${formatReference(reference)} is ${config.os}/${config.architecture}, not linux/arm64`,
      );
    }
    const layers = (manifest.layers ?? []) as Descriptor[];
    if (layers.length !== config.rootfs.diff_ids.length) {
      throw new UntainerError(
        'ERR_REGISTRY',
        `${formatReference(reference)}: ${layers.length} layers but ${config.rootfs.diff_ids.length} diff_ids`,
      );
    }
    return {
      reference,
      digest: top.digest,
      manifestDigest,
      config,
      configDigest: configDescriptor.digest,
      layers,
    };
  }

  /**
   * Make a blob available in the cache, downloading it if needed. Large blobs come as parallel
   * ranges when the server supports them. The content is checked against the digest before it
   * enters the cache, so the cache only ever holds verified blobs.
   *
   * @param reference - The image the blob belongs to (for the registry and the token scope).
   * @param descriptor - The blob's digest and size.
   * @returns The path of the cached blob.
   * @throws {UntainerError} `ERR_DIGEST` when the content does not match, `ERR_REGISTRY` or
   *   `ERR_RATE_LIMIT` for registry failures.
   */
  async blob(reference: ImageReference, descriptor: Descriptor): Promise<string> {
    const path = this.#blobPath(descriptor.digest);
    if (await exists(path)) return path;
    const temp = await this.#tempPath(descriptor.digest);
    try {
      await this.#download(reference, descriptor, temp);
      const actual = await sha256File(temp);
      if (actual !== descriptor.digest) {
        throw new UntainerError('ERR_DIGEST', `blob ${descriptor.digest} downloaded as ${actual}`);
      }
      await rename(temp, path);
      return path;
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * Make a layer's uncompressed tar available in the cache. The blob is decompressed on the host
   * (gzip or zstd, chosen by media type) and the result checked against the config's `diff_id`.
   *
   * @param reference - The image the layer belongs to.
   * @param descriptor - The compressed layer blob.
   * @param diffId - The layer's `diff_id` from the image config.
   * @returns The path of the cached tar.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for an unknown media type, `ERR_DIGEST` when either
   *   the blob or the tar does not match its digest.
   */
  async layerTar(
    reference: ImageReference,
    descriptor: Descriptor,
    diffId: string,
  ): Promise<string> {
    const path = layerTarPath(this.#options.cacheDir, diffId);
    if (await exists(path)) return path;
    const blobPath = await this.blob(reference, descriptor);
    return cacheLayerTar(
      this.#options.cacheDir,
      createReadStream(blobPath),
      descriptor,
      diffId,
      await this.#tempPath(diffId),
    );
  }

  /**
   * Fetch a manifest or index by tag or digest and compute its digest from the bytes.
   *
   * @param reference - The image.
   * @param target - A tag or a digest.
   * @returns The parsed body, its media type and its digest.
   * @throws {UntainerError} `ERR_REGISTRY` or `ERR_RATE_LIMIT`.
   */
  async #manifest(
    reference: ImageReference,
    target: string,
  ): Promise<{ body: Record<string, unknown>; mediaType: string; digest: string }> {
    const res = await this.#get(reference, `manifests/${target}`, { accept: ACCEPT });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const mediaType =
      (body.mediaType as string | undefined) ?? res.headers.get('content-type') ?? '';
    return {
      body,
      mediaType,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    };
  }

  /**
   * Read a small blob (such as a config) through the cache.
   *
   * @param reference - The image.
   * @param descriptor - The blob.
   * @returns Its bytes.
   * @throws {UntainerError} As `blob()`.
   */
  async #readBlob(reference: ImageReference, descriptor: Descriptor): Promise<Uint8Array> {
    const path = await this.blob(reference, descriptor);
    const handle = await open(path, 'r');
    try {
      return new Uint8Array(await handle.readFile());
    } finally {
      await handle.close();
    }
  }

  /**
   * Download a blob into `temp`: as parallel ranges when it is large and the server answers the
   * first range with 206, else as one stream.
   *
   * @param reference - The image.
   * @param descriptor - The blob.
   * @param temp - The file to write.
   * @returns A promise that settles once the file is complete.
   * @throws {UntainerError} `ERR_REGISTRY` or `ERR_RATE_LIMIT`.
   */
  async #download(reference: ImageReference, descriptor: Descriptor, temp: string): Promise<void> {
    const { rangeThreshold, rangeParts } = this.#options;
    const path = `blobs/${descriptor.digest}`;
    const size = descriptor.size;
    if (size < rangeThreshold || rangeParts < 2) {
      const res = await this.#get(reference, path);
      await pipeline(
        Readable.fromWeb(res.body as never),
        this.#counter(descriptor.digest),
        createWriteStream(temp),
      );
      return;
    }
    const step = Math.ceil(size / rangeParts);
    const first = await this.#get(reference, path, { range: `bytes=0-${step - 1}` });
    if (first.status !== 206) {
      await pipeline(
        Readable.fromWeb(first.body as never),
        this.#counter(descriptor.digest),
        createWriteStream(temp),
      );
      return;
    }
    const handle = await open(temp, 'w');
    try {
      /**
       * Write a range response's body into the file at its offset.
       *
       * @param res - A 206 (or, for the first range, 200) response.
       * @param offset - Where its bytes start in the blob.
       * @returns A promise that settles once the body is written.
       */
      const writeRange = async (res: Response, offset: number) => {
        let at = offset;
        for await (const chunk of Readable.fromWeb(res.body as never) as AsyncIterable<Buffer>) {
          await handle.write(chunk, 0, chunk.length, at);
          this.#options.onBytes(descriptor.digest, chunk.length);
          at += chunk.length;
        }
      };
      await Promise.all([
        writeRange(first, 0),
        ...Array.from({ length: rangeParts - 1 }, async (_, i) => {
          const start = (i + 1) * step;
          if (start >= size) return;
          const res = await this.#get(reference, path, {
            range: `bytes=${start}-${Math.min(size, start + step) - 1}`,
          });
          if (res.status !== 206)
            throw new UntainerError(
              'ERR_REGISTRY',
              `range request for ${descriptor.digest} answered ${res.status}`,
            );
          await writeRange(res, start);
        }),
      ]);
    } finally {
      await handle.close();
    }
  }

  /**
   * A pass-through stream that reports each chunk to `onBytes`.
   *
   * @param digest - The blob being downloaded.
   * @returns The stream.
   */
  #counter(digest: string): Transform {
    const onBytes = this.#options.onBytes;
    return new Transform({
      transform(chunk: Buffer, _encoding, done) {
        onBytes(digest, chunk.length);
        done(null, chunk);
      },
    });
  }

  /**
   * GET a registry path for an image, trying Docker Hub's mirrors when Docker Hub answers 429.
   *
   * @param reference - The image (registry and repository).
   * @param path - Below `/v2/<repository>/`, such as `manifests/latest`.
   * @param headers - Extra request headers (`accept`, `range`).
   * @returns A successful response (2xx).
   * @throws {UntainerError} `ERR_RATE_LIMIT` when every endpoint answered 429, `ERR_REGISTRY` for
   *   any other failure.
   */
  async #get(
    reference: ImageReference,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const bases =
      reference.registry === 'docker.io'
        ? [this.#options.dockerHubUrl, ...this.#options.mirrors]
        : [`${isLocal(reference.registry) ? 'http' : 'https'}://${reference.registry}`];
    for (const base of bases) {
      try {
        return await this.#getFrom(base, reference.repository, path, headers);
      } catch (error) {
        if (!(error instanceof RateLimited)) throw error;
      }
    }
    throw new UntainerError(
      'ERR_RATE_LIMIT',
      `${reference.registry} answered 429 (rate limit) for ${reference.repository}; pass registry credentials or a mirror`,
    );
  }

  /**
   * GET from one endpoint, answering a Bearer challenge with a token request once.
   *
   * @param base - Endpoint base URL.
   * @param repository - Repository path.
   * @param path - Below `/v2/<repository>/`.
   * @param headers - Extra request headers.
   * @returns A successful response.
   * @throws {RateLimited} On 429. {UntainerError} `ERR_REGISTRY` for any other non-2xx status.
   */
  async #getFrom(
    base: string,
    repository: string,
    path: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const url = `${base}/v2/${repository}/${path}`;
    const key = `${base} ${repository}`;
    /**
     * Send the request, with the endpoint's token once there is one.
     *
     * @returns The response.
     */
    const send = () => {
      const token = this.#tokens.get(key);
      return this.#options.fetch(url, {
        headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
    };
    let res = await send();
    if (res.status === 401) {
      await res.body?.cancel();
      const challenge = res.headers.get('www-authenticate') ?? '';
      this.#tokens.set(key, await this.#token(challenge, repository));
      res = await send();
    }
    if (res.status === 429) {
      await res.body?.cancel();
      throw new RateLimited();
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new UntainerError('ERR_REGISTRY', `GET ${url} answered ${res.status}`);
    }
    return res;
  }

  /**
   * Get a pull token for a Bearer challenge, with the configured credentials if there are any.
   *
   * @param challenge - The `WWW-Authenticate` header of a 401 response.
   * @param repository - The repository to ask pull access for.
   * @returns The token.
   * @throws {UntainerError} `ERR_REGISTRY` for a challenge that is not Bearer or a failed token request.
   */
  async #token(challenge: string, repository: string): Promise<string> {
    const params = Object.fromEntries(
      [...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]),
    );
    if (!challenge.startsWith('Bearer') || !params.realm) {
      throw new UntainerError(
        'ERR_REGISTRY',
        `unsupported registry authentication: ${challenge || 'none'}`,
      );
    }
    const url = new URL(params.realm);
    if (params.service) url.searchParams.set('service', params.service);
    url.searchParams.set('scope', params.scope ?? `repository:${repository}:pull`);
    const credentials = this.#options.credentials;
    const res = await this.#options.fetch(url, {
      headers: credentials
        ? {
            authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`,
          }
        : {},
    });
    if (!res.ok)
      throw new UntainerError(
        'ERR_REGISTRY',
        `token request to ${url.host} answered ${res.status}`,
      );
    const body = (await res.json()) as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    if (!token)
      throw new UntainerError('ERR_REGISTRY', `token response from ${url.host} has no token`);
    return token;
  }

  /** The sweep of temporary files left by processes that ended, once per client. */
  #swept: Promise<void> | undefined;

  /**
   * Where a verified blob lives in the cache.
   *
   * @param digest - `sha256:<hex>`.
   * @returns The path.
   */
  #blobPath(digest: string): string {
    return join(this.#options.cacheDir, 'blobs', 'sha256', hex(digest));
  }

  /**
   * A fresh temporary path in the cache, on the same file system so that `rename()` is atomic.
   *
   * @param digest - The content it will hold, for a readable name.
   * @returns The path; its directory exists.
   */
  async #tempPath(digest: string): Promise<string> {
    const dir = join(this.#options.cacheDir, 'tmp');
    await mkdir(dir, { recursive: true });
    this.#swept ??= sweepTemp(dir);
    await this.#swept;
    await mkdir(join(this.#options.cacheDir, 'blobs', 'sha256'), { recursive: true });
    return tempPath(this.#options.cacheDir, digest);
  }
}

/**
 * A fresh temporary path in the cache's `tmp/`, on the cache's file system so that `rename()`
 * into the cache is atomic. `sweepTemp()` removes what a killed process leaves there.
 *
 * @param cacheDir - The cache directory.
 * @param digest - The content it will hold, for a readable name.
 * @returns The path; its directory exists.
 */
export async function tempPath(cacheDir: string, digest: string): Promise<string> {
  const dir = join(cacheDir, 'tmp');
  await mkdir(dir, { recursive: true });
  return join(dir, `${hex(digest).slice(0, 16)}.${process.pid}.${randomBytes(4).toString('hex')}`);
}

/**
 * The decompressor for a layer media type.
 *
 * @param mediaType - The layer descriptor's media type.
 * @returns A gunzip or zstd stream, or undefined for an uncompressed tar.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything that is not a tar, plain, gzip or zstd.
 */
function decompressorFor(mediaType: string): Transform | undefined {
  if (/tar\+gzip$|tar\.gzip$/.test(mediaType)) return createGunzip();
  if (mediaType.endsWith('tar+zstd')) return createZstdDecompress();
  if (/\.tar$|layer\.v1\.tar$/.test(mediaType)) return undefined;
  throw new UntainerError('ERR_UNSUPPORTED', `unsupported layer media type ${mediaType}`);
}

/**
 * Where a layer's uncompressed tar lives in the cache.
 *
 * @param cacheDir - The cache directory.
 * @param diffId - The layer's `diff_id`.
 * @returns The path.
 */
export function layerTarPath(cacheDir: string, diffId: string): string {
  return join(cacheDir, 'tars', 'sha256', `${hex(diffId)}.tar`);
}

/**
 * Write a layer's uncompressed tar into the cache from its blob: decompressed on the host (gzip
 * or zstd, chosen by media type) and checked against the config's `diff_id` before it enters the
 * cache.
 *
 * @param cacheDir - The cache directory.
 * @param blob - The layer blob's bytes, already checked against the descriptor's digest.
 * @param descriptor - The blob's descriptor: its media type, and its digest for messages.
 * @param diffId - The layer's `diff_id` from the image config.
 * @param temp - A temporary path on the cache's file system.
 * @returns The path of the cached tar.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for an unknown media type, `ERR_DIGEST` when the
 *   tar does not match its `diff_id`.
 */
export async function cacheLayerTar(
  cacheDir: string,
  blob: Readable,
  descriptor: Descriptor,
  diffId: string,
  temp: string,
): Promise<string> {
  const path = layerTarPath(cacheDir, diffId);
  const decompress = decompressorFor(descriptor.mediaType);
  await mkdir(join(cacheDir, 'tars', 'sha256'), { recursive: true });
  try {
    const hash = createHash('sha256');
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    if (decompress) await pipeline(blob, decompress, hashing, createWriteStream(temp));
    else await pipeline(blob, hashing, createWriteStream(temp));
    const actual = `sha256:${hash.digest('hex')}`;
    if (actual !== diffId) {
      throw new UntainerError(
        'ERR_DIGEST',
        `layer ${descriptor.digest} decompresses to ${actual}, the config says ${diffId}`,
      );
    }
    await rename(temp, path);
    return path;
  } finally {
    await rm(temp, { force: true });
  }
}

/** A temporary file older than this goes whatever its process: its pid may have been reused. */
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Remove temporary files that a download or decompression left behind when its process was
 * killed (Ctrl-C, a timeout): files named `<digest>.<pid>.<random>` whose process no longer
 * runs, and any older than a day. A file of a process that still runs is kept: it may be a
 * build in progress.
 *
 * @param dir - The cache's `tmp/` directory.
 * @returns A promise that settles once the sweep is done; errors are ignored.
 */
export async function sweepTemp(dir: string): Promise<void> {
  const now = Date.now();
  for (const name of await readdir(dir).catch(() => [])) {
    const pid = Number(name.split('.')[1]);
    const path = join(dir, name);
    const info = await stat(path).catch(() => undefined);
    if (!info) continue;
    const old = now - info.mtimeMs > TEMP_MAX_AGE_MS;
    if (old || (pid !== process.pid && !alive(pid)))
      await rm(path, { recursive: true, force: true });
  }
}

/**
 * Whether a process runs on this machine.
 *
 * @param pid - Its id.
 * @returns True when it runs (or cannot be told, such as one of another user); false for no
 *   valid pid or a process that ended.
 */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Hash a file with SHA-256.
 *
 * @param path - The file.
 * @returns `sha256:<hex>` of its content.
 */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Whether a path exists.
 *
 * @param path - Any path.
 * @returns True when `stat()` succeeds.
 */
async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * The hex part of a digest.
 *
 * @param digest - `sha256:<hex>`.
 * @returns `<hex>`.
 */
function hex(digest: string): string {
  return digest.slice(digest.indexOf(':') + 1);
}

/**
 * Whether a registry host is on this machine, and so spoken to over plain HTTP.
 *
 * @param registry - The registry host, maybe with a port.
 * @returns True for localhost and 127.0.0.1.
 */
function isLocal(registry: string): boolean {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(registry);
}
