// An image from a file instead of a registry: an OCI image layout in a tar archive, as
// `docker save` (Docker 25 or newer), `docker buildx build --output type=oci`, `podman save
// --format oci-archive` and skopeo's `oci-archive:` write it. The archive is scanned once for
// where its files are; blobs are then read from it in place, never unpacked.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { UntainerError } from '../core/errors.ts';
import type { ArchiveImage } from '../types/archive.ts';
import type { Descriptor, OciImageConfig } from '../types/registry.ts';
import { cacheLayerTar, layerTarPath, tempPath } from './registry.ts';
import { readTar } from './tar.ts';

/** The prefix of a reference that names an archive file: `oci-archive:app.tar`. */
export const ARCHIVE_PREFIX = 'oci-archive:';

const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

/** An index or manifest descriptor, with what an archive's index adds. */
type Entry = Descriptor & { annotations?: Record<string, string> };

/**
 * Find the linux/arm64 image in an OCI layout archive and read its manifest and config. Every
 * blob read is checked against its digest.
 *
 * @param path - The archive file.
 * @returns The image: its config, its layer descriptors and where the blobs are in the file.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a file that is not an OCI layout archive, one
 *   without a linux/arm64 image, or one with several; `ERR_DIGEST` when a blob does not match
 *   its digest.
 */
export async function resolveArchive(path: string): Promise<ArchiveImage> {
  const files = new Map<string, { offset: number; size: number }>();
  try {
    for await (const entry of readTar(createReadStream(path), { data: false })) {
      if (entry.type === 'file') {
        files.set(entry.name.replace(/^\.\//, ''), { offset: entry.offset, size: entry.size });
      }
    }
  } catch (error) {
    throw new UntainerError('ERR_UNSUPPORTED', `${path} is not a tar archive`, { cause: error });
  }
  const indexFile = files.get('index.json');
  if (!indexFile) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `${path} is not an OCI image layout (no index.json): use docker save of Docker 25 or newer, ` +
        'or docker buildx build --output type=oci',
    );
  }
  const blobs = new Map<string, { offset: number; size: number }>();
  for (const [name, at] of files) {
    const match = /^blobs\/sha256\/([0-9a-f]{64})$/.exec(name);
    if (match) blobs.set(`sha256:${match[1]}`, at);
  }
  /**
   * Read a blob as JSON, checked against its digest.
   *
   * @param digest - The blob.
   * @returns The parsed content.
   */
  const json = async <T>(digest: string): Promise<T> => {
    const bytes = await readRange(path, blobAt(path, blobs, digest));
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== digest)
      throw new UntainerError('ERR_DIGEST', `blob ${digest} reads as ${actual}`);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  };
  // every image manifest the index leads to, with the name its top entry carries
  const found: Array<{ entry: Entry; ref?: string }> = [];
  /**
   * Collect the image manifests below an index, following nested indexes.
   *
   * @param entries - The index's entries.
   * @param ref - The name an entry above carried.
   * @returns A promise that settles once all are collected.
   */
  const walk = async (entries: Entry[], ref?: string): Promise<void> => {
    for (const entry of entries) {
      const name = ref ?? entry.annotations?.['io.containerd.image.name'];
      if (INDEX_TYPES.includes(entry.mediaType)) {
        await walk((await json<{ manifests?: Entry[] }>(entry.digest)).manifests ?? [], name);
      } else if (entry.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest') {
        found.push({ entry, ...(name ? { ref: name } : {}) });
      }
    }
  };
  const index = JSON.parse(new TextDecoder().decode(await readRange(path, indexFile))) as {
    manifests?: Entry[];
  };
  await walk(index.manifests ?? []);
  const images: Array<{
    entry: Entry;
    ref?: string;
    config: OciImageConfig;
    layers: Descriptor[];
  }> = [];
  const platforms: string[] = [];
  for (const { entry, ref } of found) {
    // an entry without a platform (a single image saved by buildx or podman): its config says
    let platform = entry.platform && `${entry.platform.os}/${entry.platform.architecture}`;
    let manifest: { config: Descriptor; layers?: Descriptor[] } | undefined;
    let config: (OciImageConfig & { architecture?: string; os?: string }) | undefined;
    if (!platform || platform === 'linux/arm64') {
      manifest = await json(entry.digest);
      config = await json(manifest!.config.digest);
      platform = `${config!.os}/${config!.architecture}`;
    }
    platforms.push(platform);
    // the same image under two names (docker save app:1 app:2) is one image
    if (platform === 'linux/arm64' && !images.some((i) => i.entry.digest === entry.digest)) {
      images.push({
        entry,
        ...(ref ? { ref } : {}),
        config: config!,
        layers: manifest!.layers ?? [],
      });
    }
  }
  if (images.length !== 1) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      images.length
        ? `${path} holds ${images.length} linux/arm64 images (${images.map((i) => i.ref ?? i.entry.digest).join(', ')}): save one`
        : `${path} has no linux/arm64 image (it has: ${platforms.join(', ') || 'none'}); ` +
            'build it with --platform linux/arm64',
    );
  }
  const image = images[0]!;
  if (image.layers.length !== image.config.rootfs.diff_ids.length) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `${path}: ${image.layers.length} layers but ${image.config.rootfs.diff_ids.length} diff_ids`,
    );
  }
  for (const layer of image.layers) blobAt(path, blobs, layer.digest);
  return {
    path,
    ...(image.ref ? { ref: image.ref } : {}),
    manifestDigest: image.entry.digest,
    config: image.config,
    layers: image.layers,
    blobs,
  };
}

/**
 * Make a layer's uncompressed tar available in the cache, from the archive: the blob is read in
 * place, checked against its digest, then decompressed and checked against the config's
 * `diff_id`.
 *
 * @param image - The image, from `resolveArchive()`.
 * @param index - Which layer, bottom first.
 * @param cacheDir - The cache directory.
 * @returns The path of the cached tar.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for an unknown media type, `ERR_DIGEST` when the
 *   blob or the tar does not match its digest.
 */
export async function archiveLayerTar(
  image: ArchiveImage,
  index: number,
  cacheDir: string,
): Promise<string> {
  const descriptor = image.layers[index]!;
  const diffId = image.config.rootfs.diff_ids[index]!;
  const cached = layerTarPath(cacheDir, diffId);
  const there = await open(cached).then(
    (file) => file.close().then(() => true),
    () => false,
  );
  if (there) return cached;
  const { offset, size } = blobAt(image.path, image.blobs, descriptor.digest);
  /**
   * The blob's bytes, from the archive.
   *
   * @returns A stream of them; an empty range cannot be asked of createReadStream (its end is
   *   inclusive).
   */
  const blob = () =>
    size
      ? createReadStream(image.path, { start: offset, end: offset + size - 1 })
      : Readable.from([]);
  // checked before it is decompressed: a damaged blob is a digest error, not a decompressor's
  const hash = createHash('sha256');
  for await (const chunk of blob()) hash.update(chunk as Buffer);
  const actual = `sha256:${hash.digest('hex')}`;
  if (actual !== descriptor.digest) {
    throw new UntainerError('ERR_DIGEST', `blob ${descriptor.digest} reads as ${actual}`);
  }
  return cacheLayerTar(cacheDir, blob(), descriptor, diffId, await tempPath(cacheDir, diffId));
}

/**
 * Where a blob is in the archive.
 *
 * @param path - The archive file, for the message.
 * @param blobs - The archive's blobs.
 * @param digest - The blob.
 * @returns Its offset and size.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when the archive does not hold it.
 */
function blobAt(
  path: string,
  blobs: Map<string, { offset: number; size: number }>,
  digest: string,
): { offset: number; size: number } {
  const at = blobs.get(digest);
  if (!at) throw new UntainerError('ERR_UNSUPPORTED', `${path} does not hold the blob ${digest}`);
  return at;
}

/**
 * Read a range of a file into memory.
 *
 * @param path - The file.
 * @param range - Where.
 * @param range.offset - The first byte.
 * @param range.size - How many bytes.
 * @returns The bytes.
 */
async function readRange(
  path: string,
  range: { offset: number; size: number },
): Promise<Uint8Array> {
  const file = await open(path);
  try {
    const bytes = new Uint8Array(range.size);
    await file.read(bytes, 0, range.size, range.offset);
    return bytes;
  } finally {
    await file.close();
  }
}
