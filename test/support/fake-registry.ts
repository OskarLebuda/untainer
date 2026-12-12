import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { writeTar } from '../../src/build/tar.ts';
import type { FakeImage, FakeImageOptions, FakeRegistryState } from './types.ts';

/**
 * Build the blobs of an image in memory: layer tars (compressed as asked), a config with
 * `diff_ids`, one manifest per platform and an index over them.
 *
 * @param options - Layers, compression, platforms and image config.
 * @returns The image: its blobs by digest, the index digest and the layer descriptors.
 */
export function fakeImage(options: FakeImageOptions): FakeImage {
  const blobs = new Map<string, { bytes: Uint8Array; type: string }>();
  /**
   * Store a blob and describe it.
   *
   * @param bytes - The blob.
   * @param type - Its media type.
   * @returns Its descriptor.
   */
  const put = (bytes: Uint8Array, type: string) => {
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    blobs.set(digest, { bytes, type });
    return { mediaType: type, digest, size: bytes.length };
  };
  const tars = options.layers.map((layer) => writeTar(layer));
  const diffIds = tars.map((tar) => `sha256:${createHash('sha256').update(tar).digest('hex')}`);
  const compression = options.compression ?? 'gzip';
  const layers = tars.map((tar) =>
    compression === 'zstd'
      ? put(zstdCompressSync(tar), 'application/vnd.oci.image.layer.v1.tar+zstd')
      : compression === 'none'
        ? put(tar, 'application/vnd.oci.image.layer.v1.tar')
        : put(gzipSync(tar), 'application/vnd.oci.image.layer.v1.tar+gzip'),
  );
  const manifests = (options.platforms ?? ['linux/arm64']).map((platform) => {
    const [os, architecture, variant] = platform.split('/');
    const config = put(
      new TextEncoder().encode(
        JSON.stringify({
          os,
          architecture,
          config: options.config ?? { Cmd: ['/bin/sh'] },
          rootfs: {
            type: 'layers',
            diff_ids: options.badDiffId ? diffIds.map(() => `sha256:${'0'.repeat(64)}`) : diffIds,
          },
        }),
      ),
      'application/vnd.oci.image.config.v1+json',
    );
    const manifest = put(
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          config,
          layers,
        }),
      ),
      'application/vnd.oci.image.manifest.v1+json',
    );
    return {
      ...manifest,
      platform: { os: os!, architecture: architecture!, ...(variant ? { variant } : {}) },
    };
  });
  const index = put(
    new TextEncoder().encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests,
      }),
    ),
    'application/vnd.oci.image.index.v1+json',
  );
  return { blobs, indexDigest: index.digest, layers, diffIds, tars };
}

/**
 * Serve images over the registry API on 127.0.0.1: token authentication with a Bearer challenge,
 * manifests by tag or digest, and blobs that redirect to a "CDN" path which honours Range.
 *
 * @param images - Repository:tag to image.
 * @returns The server's state (address, counters, switches) and a function that stops it.
 */
export async function fakeRegistry(
  images: Record<string, FakeImage>,
): Promise<{ state: FakeRegistryState; close: () => Promise<void> }> {
  const state: FakeRegistryState = {
    host: '',
    requests: [],
    tokenAuthorizations: [],
    rateLimited: false,
    corruptBlobs: false,
  };
  const all = new Map<string, { bytes: Uint8Array; type: string }>();
  for (const image of Object.values(images)) for (const [d, b] of image.blobs) all.set(d, b);
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${state.host}`);
    state.requests.push(
      `${req.method} ${url.pathname}${req.headers.range ? ` ${req.headers.range}` : ''}`,
    );
    if (url.pathname === '/token') {
      state.tokenAuthorizations.push(req.headers.authorization ?? '');
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ token: 'secret-token' }));
    }
    if (state.rateLimited) {
      res.statusCode = 429;
      return res.end();
    }
    const cdn = /^\/cdn\/(sha256:[0-9a-f]+)$/.exec(url.pathname);
    if (cdn) {
      const blob = all.get(cdn[1]!);
      if (!blob) return notFound(res);
      let bytes = blob.bytes;
      if (state.corruptBlobs) bytes = bytes.map((b, i) => (i === 0 ? b ^ 1 : b));
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (range) {
        res.statusCode = 206;
        return res.end(bytes.subarray(Number(range[1]), Number(range[2]) + 1));
      }
      return res.end(bytes);
    }
    const api = /^\/v2\/(.+)\/(manifests|blobs)\/(.+)$/.exec(url.pathname);
    if (!api) return notFound(res);
    if (req.headers.authorization !== 'Bearer secret-token') {
      res.statusCode = 401;
      res.setHeader(
        'www-authenticate',
        `Bearer realm="http://${state.host}/token",service="fake",scope="repository:${api[1]}:pull"`,
      );
      return res.end();
    }
    const [, repository, kind, ref] = api;
    if (kind === 'blobs') {
      if (!all.has(ref!)) return notFound(res);
      res.statusCode = 307;
      res.setHeader('location', `http://${state.host}/cdn/${ref}`);
      return res.end();
    }
    const image = images[`${repository}:${ref}`];
    const digest = image ? image.indexDigest : ref!;
    const blob = all.get(digest);
    if (!blob) return notFound(res);
    res.setHeader('content-type', blob.type);
    res.setHeader('docker-content-digest', digest);
    return res.end(blob.bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Answer 404.
 *
 * @param res - The response to end.
 * @returns Nothing.
 */
function notFound(res: import('node:http').ServerResponse): void {
  res.statusCode = 404;
  res.end();
}
