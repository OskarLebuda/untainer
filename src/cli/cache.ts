import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseManifest } from '../core/manifest.ts';
import type { CachedImage, CachePart, PruneItem } from '../types/cache.ts';
import type { LayerIndex } from '../types/pack.ts';
import type { DetachedState } from '../types/detached.ts';
import { isAlive } from './detached.ts';

/** The parts of the cache directory, and what each holds. */
const PARTS: Record<string, string> = {
  images: 'images built by `untainer run <reference>`',
  blobs: 'OCI layers as downloaded',
  tars: 'OCI layers decompressed, for builds',
  chunks: 'chunks and layer indexes of images loaded over HTTP',
  apks: 'build toolbox packages',
  'test-images': "images of untainer's own tests",
  containers: 'state and output of containers run with -d',
  tmp: 'downloads in progress',
};

/** Temporary files younger than this may belong to a build that runs now. */
const TMP_AGE_MS = 60 * 60 * 1000;

/**
 * The size of a file or a directory tree.
 *
 * @param path - The path.
 * @returns Bytes and number of files; zero for a missing path.
 */
async function usage(path: string): Promise<{ bytes: number; files: number }> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return { bytes: 0, files: 0 };
  if (!info.isDirectory()) return { bytes: info.size, files: 1 };
  let bytes = 0;
  let files = 0;
  for (const entry of await readdir(path)) {
    const u = await usage(join(path, entry));
    bytes += u.bytes;
    files += u.files;
  }
  return { bytes, files };
}

/**
 * The entries of a directory, or none when it does not exist.
 *
 * @param dir - The directory.
 * @returns The names in it.
 */
async function entries(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

/**
 * The images in the cache directory, newest first.
 *
 * @param cacheDir - The cache directory.
 * @returns Every directory under `images/`, with its manifest's name when it holds a valid image.
 */
export async function cachedImages(cacheDir: string): Promise<CachedImage[]> {
  const images: CachedImage[] = [];
  for (const entry of await entries(join(cacheDir, 'images'))) {
    const dir = join(cacheDir, 'images', entry);
    const manifestPath = join(dir, 'manifest.json');
    const info = await stat(manifestPath).catch(() => undefined);
    const { bytes } = await usage(dir);
    const image: CachedImage = { dir, bytes, created: info?.mtime ?? (await stat(dir)).mtime };
    if (info && (await valid(dir))) {
      const manifest = parseManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
      image.name = manifest.tag ? `${manifest.name}:${manifest.tag}` : manifest.name;
      image.source = manifest.source?.ref;
    }
    images.push(image);
  }
  return images.sort((a, b) => b.created.getTime() - a.created.getTime());
}

/**
 * Whether a directory holds a usable image: a valid manifest and an index for every layer.
 *
 * @param dir - The directory.
 * @returns True when it does.
 */
async function valid(dir: string): Promise<boolean> {
  try {
    const manifest = parseManifest(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')));
    for (const layer of manifest.layers) {
      await stat(join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.json`));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The parts of the cache directory and their sizes.
 *
 * @param cacheDir - The cache directory.
 * @returns One entry per known part, present or not.
 */
export async function cacheParts(cacheDir: string): Promise<CachePart[]> {
  return Promise.all(
    Object.entries(PARTS).map(async ([name, description]) => ({
      name,
      description,
      ...(await usage(join(cacheDir, name))),
    })),
  );
}

/**
 * What `untainer prune` removes. By default what is unused or can be made again without the
 * network: image directories that hold no valid image, decompressed layer tars (made again from
 * the blobs), downloads older than an hour, and chunks in the chunk store that no layer index
 * there lists. With `all`, also everything that can be downloaded or built again: blobs, built
 * images, the chunk store, toolbox packages and test images.
 *
 * @param cacheDir - The cache directory.
 * @param options - `all`: remove everything that can be fetched or built again.
 * @returns The paths to remove, with their sizes and reasons.
 */
export async function prunePlan(
  cacheDir: string,
  options: { all?: boolean } = {},
): Promise<PruneItem[]> {
  const items: PruneItem[] = [];
  /**
   * Add a path to the plan when it exists.
   *
   * @param path - The path.
   * @param reason - Why it goes.
   * @returns A promise that settles once it is added or skipped.
   */
  const add = async (path: string, reason: string) => {
    const { bytes, files } = await usage(path);
    if (files > 0 || (await stat(path).catch(() => undefined))) items.push({ path, bytes, reason });
  };
  if (options.all) {
    for (const name of Object.keys(PARTS)) {
      // the state of a running container is not made again
      if (name !== 'containers') await add(join(cacheDir, name), `--all: ${PARTS[name]}`);
    }
    items.push(...(await exitedContainers(cacheDir)));
    return items;
  }
  for (const image of await cachedImages(cacheDir)) {
    if (!image.name)
      await add(image.dir, 'not a valid image (no manifest or a missing layer index)');
  }
  await add(
    join(cacheDir, 'tars'),
    'decompressed layers, made again from the blobs when a build needs them',
  );
  const now = Date.now();
  for (const entry of await entries(join(cacheDir, 'tmp'))) {
    const path = join(cacheDir, 'tmp', entry);
    const info = await stat(path).catch(() => undefined);
    if (info && now - info.mtime.getTime() > TMP_AGE_MS)
      await add(path, 'a download left over (older than an hour)');
  }
  items.push(...(await unreferencedChunks(join(cacheDir, 'chunks'))));
  items.push(...(await exitedContainers(cacheDir)));
  return items;
}

/**
 * The state files and output of containers run with `-d` that are gone (exited, or their process
 * died).
 *
 * @param cacheDir - The cache directory.
 * @returns Two items per such container.
 */
async function exitedContainers(cacheDir: string): Promise<PruneItem[]> {
  const items: PruneItem[] = [];
  const dir = join(cacheDir, 'containers');
  for (const entry of await entries(dir)) {
    if (!entry.endsWith('.json')) continue;
    const path = join(dir, entry);
    const state = await readFile(path, 'utf8')
      .then((text) => JSON.parse(text) as DetachedState)
      .catch(() => undefined);
    if (state && state.phase !== 'exited' && isAlive(state.pid)) continue;
    for (const [file, reason] of [
      [path, 'the state of a container that exited'],
      [path.replace(/\.json$/, '.log'), 'the output of a container that exited'],
    ] as const) {
      const { bytes, files } = await usage(file);
      if (files) items.push({ path: file, bytes, reason });
    }
  }
  return items;
}

/**
 * Chunks in a chunk store directory that no layer index in it lists.
 *
 * @param dir - The store's directory (`dirStore`'s layout).
 * @returns One item per such chunk.
 */
async function unreferencedChunks(dir: string): Promise<PruneItem[]> {
  const files: string[] = [];
  for (const sub of await entries(dir)) {
    for (const name of await entries(join(dir, sub))) files.push(join(dir, sub, name));
  }
  const used = new Set<string>();
  for (const file of files.filter((f) => f.split('/').at(-1)!.startsWith('index-'))) {
    try {
      const index = JSON.parse(await readFile(file, 'utf8')) as LayerIndex;
      for (const hash of index.chunks) if (hash) used.add(hash);
    } catch {
      // an index that does not parse lists nothing
    }
  }
  const items: PruneItem[] = [];
  for (const file of files) {
    const name = file.split('/').at(-1)!;
    if (name.startsWith('index-') || name.endsWith('.tmp') || used.has(name)) continue;
    items.push({
      path: file,
      bytes: (await stat(file)).size,
      // a snapshot's image is not in the store: whether one still uses it cannot be told
      reason: name.startsWith('snapshot-')
        ? 'a snapshot for a warm start (the next one of its image fetches it again)'
        : 'a chunk no stored layer index lists',
    });
  }
  return items;
}

/**
 * Remove what a plan lists.
 *
 * @param items - From `prunePlan()`.
 * @returns The bytes freed.
 */
export async function prune(items: readonly PruneItem[]): Promise<number> {
  let freed = 0;
  for (const item of items) {
    await rm(item.path, { recursive: true, force: true });
    freed += item.bytes;
  }
  return freed;
}
