import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { isUntainerError, UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import type {
  BuildOptions,
  BuildProfile,
  BuildProgress,
  BuildResult,
  LayersInput,
  MemoryProfile,
  SlimMode,
} from '../types/build.ts';
import type { ImageConfig, LayerRef, Manifest } from '../types/manifest.ts';
import type { LayerIndex, PackedLayer } from '../types/pack.ts';
import type { OciImageConfig } from '../types/registry.ts';
import type { TarEntryInput } from '../types/tar.ts';
import { Builder, rootAttributes } from './builder.ts';
import { readErofs } from './erofs.ts';
import { copyLayer, DEFAULT_CHUNK_SIZE, packLayer, unpackLayer } from './pack.ts';
import { listPackages } from './packages.ts';
import { rebaseEntries } from './rebase.ts';
import { fileBlocks, slimChunks } from './slim.ts';
import { writeTar } from './tar.ts';
import { DEFAULT_BOOT_PART_SIZE, WHOLE_BASE_LIMIT, writeBootBundle } from './boot.ts';
import { LAYOUT_CHUNK_SIZE, layoutByReads } from './layout.ts';
import { memoryFor, profileImage } from './profile.ts';
import { resumeReads, SNAPSHOT_FILE, snapshotImage } from './snapshot.ts';
import { formatReference, parseReference } from './reference.ts';
import { RegistryClient } from './registry.ts';
import { ARCHIVE_PREFIX, archiveLayerTar, resolveArchive } from './archive.ts';

/**
 * Build a micro-image from an image in a registry: resolve linux/arm64, download and verify the
 * layers into the cache, merge them into one erofs image in the builder VM, and write the image
 * directory (manifest, layer index, chunks). `oci-archive:FILE` builds from a file instead: an
 * OCI image layout in a tar archive, as `docker save` writes it (Docker 25 or newer), so an
 * image built on this machine needs no registry.
 *
 * @param ref - An image reference, such as `postgres:17-alpine`, or `oci-archive:app.tar`.
 * @param options - Output directory, cache, chunk size, registry settings.
 * @returns The manifest, the step timings and the sizes.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a bad reference, no linux/arm64 image, or a file
 *   that is not an OCI layout archive; `ERR_REGISTRY`, `ERR_RATE_LIMIT` or `ERR_DIGEST` from the
 *   registry (`ERR_DIGEST` also from an archive), `ERR_VM` from the builder.
 * @example
 * const result = await build('node:24-alpine', { outDir: './images/node' });
 * @example
 * // docker build --platform linux/arm64 -t app . && docker save -o app.tar app
 * const result = await build('oci-archive:app.tar', { outDir: './images/app' });
 */
export async function build(ref: string, options: BuildOptions): Promise<BuildResult> {
  if (ref.startsWith(ARCHIVE_PREFIX))
    return buildArchive(ref.slice(ARCHIVE_PREFIX.length), options);
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const reference = parseReference(ref);
  const downloaded = new Map<string, number>();
  let total = 0;
  /**
   * Tell `onProgress` how much of the image's layers is here, counting cached layers as done.
   *
   * @returns Nothing.
   */
  const report = () => {
    let done = 0;
    for (const bytes of downloaded.values()) done += bytes;
    options.onProgress?.({
      step: 'download',
      state: 'progress',
      bytes: { done: Math.min(done, total), total },
    });
  };
  const registry = new RegistryClient({
    onBytes: (digest, bytes) => {
      downloaded.set(digest, (downloaded.get(digest) ?? 0) + bytes);
      report();
    },
    cacheDir,
    mirrors: options.mirrors,
    credentials: options.credentials,
  });
  const { value: image, ms: resolveMs } = await step(options, 'resolve', () =>
    registry.resolve(reference),
  );
  total = image.layers.reduce((n, l) => n + l.size, 0);
  const { value: tars, ms: downloadMs } = await step(options, 'download', () =>
    Promise.all(
      image.layers.map(async (layer, i) => {
        const tar = await registry.layerTar(reference, layer, image.config.rootfs.diff_ids[i]!);
        downloaded.set(layer.digest, layer.size);
        report();
        return tar;
      }),
    ),
  );
  const name = reference.repository.slice(reference.repository.lastIndexOf('/') + 1);
  const diffIds = image.config.rootfs.diff_ids;
  const base = await findBase(options.bases ?? (await imageDirs(join(cacheDir, 'bases'))), diffIds);
  const result = await buildFromLayers(
    {
      tars,
      config: image.config.config,
      name,
      tag: reference.tag,
      source: {
        type: 'oci',
        ref: formatReference(reference),
        digest: image.digest,
        layers: diffIds,
      },
      ...(base ? { base } : {}),
    },
    { ...options, cacheDir },
  );
  return {
    ...result,
    timings: { resolve: resolveMs, download: downloadMs, ...result.timings },
    sizes: { ...result.sizes, ociCompressed: image.layers.reduce((n, l) => n + l.size, 0) },
  };
}

/**
 * Build a micro-image from an OCI layout archive (`oci-archive:FILE`): find its linux/arm64
 * image, unpack its layers into the cache, and build as from a registry. The image takes the
 * name and tag the archive records, or the file's name.
 *
 * @param path - The archive file.
 * @param options - As for `build()`.
 * @returns The manifest, the step timings and the sizes.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a file that is not an OCI layout archive or has
 *   no single linux/arm64 image, `ERR_DIGEST` when a blob does not match its digest, `ERR_VM`
 *   from the builder.
 */
async function buildArchive(path: string, options: BuildOptions): Promise<BuildResult> {
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const { value: image, ms: resolveMs } = await step(options, 'resolve', () =>
    resolveArchive(resolve(path)),
  );
  const total = image.layers.reduce((n, l) => n + l.size, 0);
  let done = 0;
  // 'download': the layers come out of the file, not off the network, but it is the same step
  const { value: tars, ms: downloadMs } = await step(options, 'download', async () => {
    const paths: string[] = [];
    for (const [i, layer] of image.layers.entries()) {
      paths.push(await archiveLayerTar(image, i, cacheDir));
      done += layer.size;
      options.onProgress?.({ step: 'download', state: 'progress', bytes: { done, total } });
    }
    return paths;
  });
  // the name the archive records, when it is a reference; else the file's name
  let reference: ReturnType<typeof parseReference> | undefined;
  try {
    reference = image.ref ? parseReference(image.ref) : undefined;
  } catch {
    reference = undefined;
  }
  const repository = reference?.repository ?? basename(path).replace(/\.tar$/, '');
  const diffIds = image.config.rootfs.diff_ids;
  const base = await findBase(options.bases ?? (await imageDirs(join(cacheDir, 'bases'))), diffIds);
  const result = await buildFromLayers(
    {
      tars,
      config: image.config.config,
      name: repository.slice(repository.lastIndexOf('/') + 1),
      ...(reference?.tag ? { tag: reference.tag } : {}),
      source: {
        type: 'oci-archive',
        ref: reference ? formatReference(reference) : basename(path),
        digest: image.manifestDigest,
        layers: diffIds,
      },
      ...(base ? { base } : {}),
    },
    { ...options, cacheDir },
  );
  return {
    ...result,
    timings: { resolve: resolveMs, download: downloadMs, ...result.timings },
    sizes: { ...result.sizes, ociCompressed: total },
  };
}

/**
 * The image directories in a directory.
 *
 * @param dir - The directory; missing is no images.
 * @returns The paths of its subdirectories that have a manifest.json, sorted.
 */
async function imageDirs(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: string[] = [];
  for (const name of names.sort()) {
    if (
      await readFile(join(dir, name, 'manifest.json')).then(
        () => true,
        () => false,
      )
    ) {
      found.push(join(dir, name));
    }
  }
  return found;
}

/**
 * Find the base to build an image over: a one-layer image whose source layers the image's start
 * with, and are fewer; the longest such wins.
 *
 * @param dirs - Candidate image directories; unreadable ones are skipped.
 * @param diffIds - The image's layers (OCI `diff_ids`), bottom first.
 * @returns The base's directory and manifest, or undefined.
 */
async function findBase(
  dirs: readonly string[],
  diffIds: readonly string[],
): Promise<{ dir: string; manifest: Manifest } | undefined> {
  let best: { dir: string; manifest: Manifest; length: number } | undefined;
  for (const dir of dirs) {
    let manifest: Manifest;
    try {
      manifest = parseManifest(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')));
    } catch {
      continue;
    }
    const layers = manifest.source?.layers ?? [];
    if (manifest.layers.length !== 1 || !layers.length || layers.length >= diffIds.length) continue;
    if (!layers.every((d, i) => d === diffIds[i])) continue;
    if (!best || layers.length > best.length) best = { dir, manifest, length: layers.length };
  }
  return best && { dir: best.dir, manifest: best.manifest };
}

/**
 * Build a micro-image from layer tars already on disk.
 *
 * @param input - The tars, the OCI config, the image's name and source, and a base to build over.
 * @param options - Output directory, cache, chunk size, probe, builder.
 * @returns The manifest, the step timings and the sizes.
 * @throws {UntainerError} `ERR_VM` from the builder, `ERR_MANIFEST` when the result is not a
 *   valid manifest (a bug).
 */
export async function buildFromLayers(
  input: LayersInput,
  options: BuildOptions,
): Promise<BuildResult> {
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const outDir = resolve(options.outDir);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, '.work'), { recursive: true });
  const erofs = join(outDir, '.work', 'image.erofs');
  const saved = options.fromProfile;
  const profiled = (Boolean(options.probe) && options.profile !== false) || Boolean(saved);
  // laid out by the start: written chunk-based with chunks of one block, so any block can move
  const layout = profiled && options.layout !== false;
  const base = input.base;
  const baseLayer = base?.manifest.layers[0];
  // the layer this build makes: over a base, the second
  const own = base ? 1 : 0;
  /**
   * Copy the base's layer files into the image, so that the image directory is complete.
   *
   * @returns A promise that settles once copied.
   */
  const copyBase = async () => {
    if (base && baseLayer) await copyLayer(base.dir, baseLayer, outDir);
  };
  // plugins: files on top of the image's layers, and its config before it is recorded
  const plugins = options.plugins ?? [];
  const extra: TarEntryInput[] = [];
  for (const plugin of plugins) {
    extra.push(...((await plugin.build?.files?.({ name: input.name, tag: input.tag })) ?? []));
  }
  let config = imageConfig(input.config);
  for (const plugin of plugins) config = (await plugin.build?.config?.(config)) ?? config;
  const tars = [...input.tars];
  if (extra.length) {
    const tar = join(outDir, '.work', 'plugins.tar');
    await writeFile(tar, writeTar(extra));
    tars.push(tar);
  }
  // the builder's start (toolbox and VM) is part of the build step, so that no time goes unreported
  let builder = options.builder;
  try {
    const { ms: buildMs } = await step(options, 'build', async () => {
      builder ??= await Builder.start({
        cacheDir,
        toolboxMirrors: options.toolboxMirrors,
        log: options.log,
      });
      const root = await rootAttributes(tars);
      const chunkSize = layout ? LAYOUT_CHUNK_SIZE : undefined;
      if (!base || !baseLayer) {
        await builder.image(tars, root, erofs, chunkSize);
        return;
      }
      // over a base: the whole image, then what it adds to the base, as a layer of its own
      const whole = join(outDir, '.work', 'whole.erofs');
      await builder.image(tars, root, whole);
      const entries = rebaseEntries(
        readErofs(await unpackLayer(base.dir, baseLayer)),
        readErofs(new Uint8Array(await readFile(whole))),
      );
      await rm(whole);
      const tar = join(outDir, '.work', 'layer.tar');
      await writeFile(tar, writeTar(entries));
      await builder.layer(tar, erofs, chunkSize);
      await rm(tar);
    });
    /**
     * The image's manifest, for a packed layer.
     *
     * @param packed - The layer.
     * @returns The manifest, without what the profile adds.
     */
    const manifestFor = (packed: PackedLayer): Manifest =>
      parseManifest({
        schema: 1,
        name: input.name,
        ...(input.tag ? { tag: input.tag } : {}),
        arch: 'aarch64',
        ...(input.source ? { source: input.source } : {}),
        layers: [
          ...(baseLayer ? [{ ...baseLayer, role: 'base' as const }] : []),
          {
            digest: packed.digest,
            role: options.asBase && !baseLayer ? ('base' as const) : ('app' as const),
            size: packed.size,
          },
        ],
        config,
        ...(options.probe || options.memoryMiB
          ? {
              profile: {
                ...(options.probe ? { probe: options.probe } : {}),
                ...(options.memoryMiB ? { memoryMiB: options.memoryMiB } : {}),
              },
            }
          : {}),
        annotations: {},
      });
    const timings: Record<string, number> = { build: buildMs };
    let slimResult: BuildResult['slim'];
    // the image a saved profile fits: the layer as built, before the layout
    const built = profiled ? await fileDigest(erofs) : '';
    if (saved && saved.built !== built) {
      throw new UntainerError(
        'ERR_DIGEST',
        `the profile was made for another build of the image (${saved.built}, this one is ${built})`,
      );
    }
    let blocks: number[] = [];
    // the peak memory of every start the build makes (MiB), for a record that does not depend on one
    const peaks: number[] = [];
    if (layout) {
      if (!saved) {
        // one start to see which blocks it reads; the image is packed for it, then laid out
        const draft = await packLayer(erofs, outDir, options.chunkSize ?? DEFAULT_CHUNK_SIZE, 1);
        await copyBase();
        await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifestFor(draft)));
      }
      const { ms } = await step(options, 'layout', async () => {
        let first = saved?.blocks;
        if (!first) {
          const start = await profileImage(
            outDir,
            options.profileEnv,
            options.profileCmd,
            options.profileScript,
          );
          peaks.push(start.peakMiB);
          first = start.blockOrder[own] ?? [];
        }
        blocks = [...new Set(first)].sort((a, b) => a - b);
        try {
          const laid = layoutByReads(new Uint8Array(await readFile(erofs)), blocks);
          // checked before it replaces the image, independently of the code that wrote it (the
          // layout rewrites the chunk indexes and the superblock's checksum): fsck.erofs, and the
          // kernel's view of the whole tree, which must not change
          const candidate = join(outDir, '.work', 'laid.erofs');
          await writeFile(candidate, laid.image);
          await builder!.check(candidate);
          const [before, after] = [
            await builder!.treeDigest(erofs),
            await builder!.treeDigest(candidate),
          ];
          if (before !== after) {
            throw new Error(`the laid-out tree differs from the image's (${after}, not ${before})`);
          }
          await rename(candidate, erofs);
        } catch (error) {
          // the chunk-based image is a valid image as it is, only not laid out
          (options.onWarning ?? console.warn)(
            `the image is not laid out by its start: ${(error as Error).message}`,
          );
        }
        await rm(join(outDir, 'chunks'), { recursive: true, force: true });
        await rm(join(outDir, 'layers'), { recursive: true, force: true });
      });
      timings.layout = ms;
    }
    const { value: packed, ms: packMs } = await step(options, 'pack', () =>
      packLayer(erofs, outDir, options.chunkSize ?? DEFAULT_CHUNK_SIZE, options.zstdLevel),
    );
    timings.pack = packMs;
    await copyBase();
    const manifest = manifestFor(packed);
    await writeFile(join(outDir, 'manifest.json'), manifestJson(manifest));
    if (profiled) {
      // one start of the image: its memory, and the chunks it reads for the boot bundles
      let measured: MemoryProfile;
      if (saved) {
        measured = {
          peakMiB: saved.peakMiB,
          memoryMiB: saved.memoryMiB,
          // over a base the image's own layer is the second, the base's read order the first
          readOrder: own ? [saved.baseReadOrder ?? [], saved.readOrder] : [saved.readOrder],
          blockOrder: Object.assign([], { [own]: saved.readBlocks }),
        };
      } else {
        const { value, ms } = await step(options, 'profile', () =>
          profileImage(outDir, options.profileEnv, options.profileCmd, options.profileScript),
        );
        measured = value;
        peaks.push(value.peakMiB);
        timings.profile = ms;
      }
      // the highest peak of every start the build made, so that one quieter start does not decide
      const recorded = saved ? saved.memoryMiB : memoryFor(Math.max(...peaks, measured.peakMiB));
      const profile: BuildProfile = {
        schema: 1,
        built,
        blocks,
        readOrder: measured.readOrder[own] ?? [],
        readBlocks: [...new Set(measured.blockOrder[own] ?? [])].sort((a, b) => a - b),
        ...(baseLayer ? { baseReadOrder: measured.readOrder[0] ?? [] } : {}),
        peakMiB: measured.peakMiB,
        memoryMiB: recorded,
        ...(peaks.length ? { peaks } : saved?.peaks ? { peaks: saved.peaks } : {}),
      };
      await writeFile(join(outDir, 'profile.json'), `${JSON.stringify(profile)}\n`);
      if (!options.memoryMiB) manifest.profile = { ...manifest.profile, memoryMiB: recorded };
      const partSize = options.bootPartSize ?? DEFAULT_BOOT_PART_SIZE;
      if (partSize > 0) {
        // a base keeps its own boot bundle, shared by every image over it
        const layer = manifest.layers[own]!;
        let order = measured.readOrder[own] ?? [];
        if (options.asBase && (await compressedBytes(outDir, layer)) <= WHOLE_BASE_LIMIT) {
          // a small base's bundle holds all of it, the start's chunks first: images over it read
          // different parts of it, and the first one to start brings it all for the others
          const index = await layerIndex(outDir, layer);
          const first = new Set(order);
          order = [
            ...order,
            ...new Set(index.chunks.filter((h): h is string => !!h && !first.has(h))),
          ];
        }
        const boot = await writeBootBundle(outDir, order, partSize);
        if (boot) layer.boot = boot;
      }
      const baseRef = baseLayer ? manifest.layers[0]! : undefined;
      if (baseRef && (await compressedBytes(outDir, baseRef)) > WHOLE_BASE_LIMIT) {
        // a large base has no whole bundle: the image lists the base chunks its start reads, and
        // the runtime fetches those the store does not have already
        const index = await layerIndex(outDir, baseRef);
        const first = new Map<string, number>();
        index.chunks.forEach((h, i) => {
          if (h && !first.has(h)) first.set(h, i);
        });
        delete baseRef.boot;
        baseRef.prefetch = [
          ...new Set((measured.readOrder[0] ?? []).flatMap((h) => first.get(h) ?? [])),
        ];
      }
      await writeFile(join(outDir, 'manifest.json'), manifestJson(manifest));
      if (options.slim) {
        const slim = options.slim;
        const { value: slimmed, ms: slimMs } = await step(options, 'slim', () =>
          slimImage(
            outDir,
            erofs,
            manifest,
            own,
            slim.trace === false ? [] : (measured.readOrder[own] ?? []),
            slim.trace === false ? [] : measured.blockOrder[own],
            slim.keep ?? [],
            slim.mode ?? 'files',
            // a saved profile builds without starting the image, so without the check start
            saved ? undefined : options,
          ),
        );
        timings.slim = slimMs;
        slimResult = slimmed;
      }
    }
    if (options.snapshot) {
      if (!profiled) {
        throw new UntainerError(
          'ERR_UNSUPPORTED',
          'a snapshot is taken once the image is ready: build it with a probe (--probe)',
        );
      }
      const names = snapshotEnvNames(manifest.config.env, options.profileEnv);
      if (names) (options.onWarning ?? console.warn)(names);
      const { value, ms } = await step(options, 'snapshot', async () => {
        const info = await snapshotImage(
          outDir,
          manifest.profile?.memoryMiB ?? options.memoryMiB,
          options.profileEnv,
          options.profileCmd,
        );
        // resumed once from the manifest that has it: what a resume reads that a cold start did
        // not, which 'auto' fetches with the snapshot
        manifest.snapshot = info;
        await writeFile(join(outDir, 'manifest.json'), manifestJson(manifest));
        return {
          ...info,
          chunks: await resumeReads(
            outDir,
            options.profileEnv,
            options.profileCmd,
            options.profileScript,
          ),
        };
      });
      manifest.snapshot = value;
      timings.snapshot = ms;
      await writeFile(join(outDir, 'manifest.json'), manifestJson(manifest));
    }
    // what is installed in it, and under which licenses, from its package managers' files
    await writeFile(
      join(outDir, 'packages.json'),
      `${JSON.stringify(await listPackages(tars, input.config), null, 2)}\n`,
    );
    const result: BuildResult = {
      dir: outDir,
      manifest,
      timings,
      sizes: { image: packed.size, chunksCompressed: packed.compressedBytes },
      ...(base ? { base: { dir: base.dir, name: base.manifest.name } } : {}),
      ...(slimResult ? { slim: slimResult } : {}),
    };
    for (const plugin of plugins) await plugin.build?.done?.(result);
    return result;
  } finally {
    await rm(join(outDir, '.work'), { recursive: true, force: true });
    if (!options.builder) await builder?.close();
  }
}

/**
 * Remove from an image the chunks of its own layer that hold only file data it does not need, by
 * `mode` (`slimChunks()`), list them in the manifest (`layers[].removed`),
 * delete their files, and start the image once more, which must get ready without them.
 *
 * @param outDir - The image directory, with its manifest written.
 * @param erofs - The layer's erofs image.
 * @param manifest - The manifest; its layer gets `removed`, and it is written again.
 * @param own - Which layer is the image's own (the other is a base, never slimmed).
 * @param read - Hashes of the chunks the start read; empty to keep only `keep`.
 * @param readBlocks - The blocks the start read, when known.
 * @param keep - Paths to keep whole.
 * @param mode - Keep whole files the start touched, or only the chunks it read.
 * @param options - The start's environment and command; without, no start checks the result.
 * @returns How many chunks it removed of how many, and the bytes of the chunk files left.
 * @throws {UntainerError} `ERR_SLIM` for a kept path the image does not have, or when the start
 *   reads a removed chunk (the message names the files in it).
 */
async function slimImage(
  outDir: string,
  erofs: string,
  manifest: Manifest,
  own: number,
  read: readonly string[],
  readBlocks: readonly number[] | undefined,
  keep: readonly string[],
  mode: SlimMode,
  options: BuildOptions | undefined,
): Promise<NonNullable<BuildResult['slim']>> {
  const layer = manifest.layers[own]!;
  /**
   * A layer's index.
   *
   * @param digest - The layer's digest.
   * @returns Its index.
   */
  const indexOf = async (digest: string) =>
    JSON.parse(
      await readFile(join(outDir, 'layers', `${digest.slice('sha256:'.length)}.json`), 'utf8'),
    ) as LayerIndex;
  const index = await indexOf(layer.digest);
  const image = readErofs(new Uint8Array(await readFile(erofs)));
  const hashes = new Set(read);
  const readChunks = new Set(index.chunks.flatMap((h, i) => (h && hashes.has(h) ? [i] : [])));
  const removed = slimChunks(
    image,
    index,
    readChunks,
    readBlocks && new Set(readBlocks),
    keep,
    mode,
  );
  const gone = new Set(removed);
  let keptBytes = 0;
  for (const hash of new Set(index.chunks.filter((h, i): h is string => !!h && !gone.has(i)))) {
    keptBytes += (await stat(join(outDir, 'chunks', hash.slice(0, 2), `${hash}.zst`))).size;
  }
  const result = { removed: removed.length, chunks: index.chunks.length, keptBytes };
  if (!removed.length) return result;
  layer.removed = removed;
  // which files each removed chunk held: a container that reads one is told which file it was
  const owner = fileBlocks(image);
  const perChunk = index.chunkSize / image.blockSize;
  const files: Record<string, string[]> = {};
  for (const i of removed) {
    const inChunk = new Set<string>();
    for (let b = i * perChunk; b < (i + 1) * perChunk; b++) {
      for (const f of owner.get(b) ?? []) inChunk.add(`/${f}`);
    }
    files[String(i)] = [...inChunk].sort();
  }
  const map = new TextEncoder().encode(`${JSON.stringify({ chunks: files })}\n`);
  const mapHash = createHash('sha256').update(map).digest('hex');
  await mkdir(join(outDir, 'slim'), { recursive: true });
  await writeFile(join(outDir, 'slim', `${mapHash}.json`), map);
  layer.removedFiles = mapHash;
  await writeFile(join(outDir, 'manifest.json'), manifestJson(manifest));
  // the files of removed chunks that no chunk the image keeps shares
  const used = new Set<string>();
  for (const l of manifest.layers) {
    const gone = new Set(l.removed ?? []);
    for (const [i, h] of (await indexOf(l.digest)).chunks.entries())
      if (h && !gone.has(i)) used.add(h);
  }
  for (const i of removed) {
    const hash = index.chunks[i]!;
    if (!used.has(hash))
      await rm(join(outDir, 'chunks', hash.slice(0, 2), `${hash}.zst`), { force: true });
  }
  if (!options) return result;
  try {
    await profileImage(outDir, options.profileEnv, options.profileCmd, options.profileScript);
  } catch (error) {
    const at = (error as { chunkOffset?: number }).chunkOffset;
    if (!isUntainerError(error, 'ERR_SLIM') || at === undefined) throw error;
    const files = new Set<string>();
    for (let b = at / image.blockSize; b < (at + index.chunkSize) / image.blockSize; b++) {
      for (const f of owner.get(b) ?? []) files.add(`/${f}`);
    }
    const list = [...files];
    throw new UntainerError(
      'ERR_SLIM',
      `the start read a part of ${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''} that --slim removed: keep ${list.length === 1 ? 'it' : 'them'} with ${list
        .slice(0, 3)
        .map((f) => `--keep ${f}`)
        .join(' ')}`,
      { cause: error },
    );
  }
  return result;
}

/**
 * A manifest as written to `manifest.json`: indented, with lists of numbers (chunk indexes) on one
 * line, since a warm start fetches the manifest and nothing else.
 *
 * @param manifest - The manifest.
 * @returns Its JSON, with a newline at the end.
 */
export function manifestJson(manifest: Manifest): string {
  const text = JSON.stringify(manifest, null, 2).replace(
    /\[\s*(-?\d+(?:,\s*-?\d+)*)\s*\]/g,
    (_, inner: string) => `[${inner.replace(/\s+/g, '')}]`,
  );
  return `${text}\n`;
}

/**
 * A layer's index in an image directory.
 *
 * @param dir - The image directory.
 * @param layer - The layer.
 * @returns Its index.
 */
async function layerIndex(dir: string, layer: LayerRef): Promise<LayerIndex> {
  const hex = layer.digest.slice('sha256:'.length);
  return JSON.parse(await readFile(join(dir, 'layers', `${hex}.json`), 'utf8')) as LayerIndex;
}

/**
 * The bytes of a layer's compressed chunks in an image directory, each stored chunk once.
 *
 * @param dir - The image directory.
 * @param layer - The layer.
 * @returns The bytes.
 */
async function compressedBytes(dir: string, layer: LayerRef): Promise<number> {
  let total = 0;
  for (const hash of new Set((await layerIndex(dir, layer)).chunks)) {
    if (hash) total += (await stat(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))).size;
  }
  return total;
}

/**
 * The `sha256:` digest of a file.
 *
 * @param path - The file.
 * @returns Its digest.
 */
async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Translate the OCI image config into the manifest's `config`, with Docker's defaults for what
 * the image leaves out.
 *
 * @param oci - The OCI config's `config` object, if the image has one.
 * @returns Entrypoint, command, environment, working directory, user, TCP ports and volumes.
 */
export function imageConfig(oci: OciImageConfig['config']): ImageConfig {
  const env: Record<string, string> = {};
  for (const entry of oci?.Env ?? []) {
    const at = entry.indexOf('=');
    if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return {
    entrypoint: oci?.Entrypoint ?? [],
    cmd: oci?.Cmd ?? [],
    env,
    workdir: oci?.WorkingDir || '/',
    user: oci?.User || '0:0',
    ports: Object.keys(oci?.ExposedPorts ?? {})
      .filter((p) => !p.endsWith('/udp'))
      .map((p) => Number.parseInt(p))
      .filter((p) => p > 0 && p < 65536),
    volumes: Object.keys(oci?.Volumes ?? {}),
  };
}

/**
 * The default cache directory.
 *
 * @returns `$XDG_CACHE_HOME/untainer`, or ~/.cache/untainer.
 */
export function defaultCacheDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'untainer');
}

/**
 * Run one step of a build, report its start and end, and time it.
 *
 * @param options - The build options, for `onProgress`.
 * @param name - The step.
 * @param run - The step's work.
 * @returns What the work returned, and how many milliseconds it took.
 * @throws {unknown} Whatever the work throws.
 */
async function step<T>(
  options: BuildOptions,
  name: BuildProgress['step'],
  run: () => Promise<T>,
): Promise<{ value: T; ms: number }> {
  options.onProgress?.({ step: name, state: 'start' });
  const started = performance.now();
  const value = await run();
  const ms = Math.round(performance.now() - started);
  options.onProgress?.({ step: name, state: 'done', ms });
  return { value, ms };
}

/**
 * The warning for a snapshot of a container with an environment: the snapshot is the guest's
 * memory, so every variable's value is in it in the clear. Names only, never values.
 *
 * @param image - The image's own environment.
 * @param given - The environment given to the build (`-e`, `profileEnv`).
 * @returns The warning, or undefined without any variable.
 */
export function snapshotEnvNames(
  image: Record<string, string>,
  given: Record<string, string> = {},
): string | undefined {
  const own = Object.keys(given);
  const fromImage = Object.keys(image).filter((name) => !(name in given));
  if (!own.length && !fromImage.length) return undefined;
  const parts = [
    ...(own.length ? [`given to the build (-e): ${own.join(', ')}`] : []),
    ...(fromImage.length ? [`from the image: ${fromImage.join(', ')}`] : []),
  ];
  return (
    `the snapshot holds the container's environment, values in the clear, in ${SNAPSHOT_FILE}: ` +
    `${parts.join('; ')}. Whoever can read the image can read them; publish it only without ` +
    `secrets among them`
  );
}
