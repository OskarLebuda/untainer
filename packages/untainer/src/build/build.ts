import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseManifest } from '../core/manifest.ts';
import type { BuildOptions, BuildProgress, BuildResult, LayersInput } from '../types/build.ts';
import type { ImageConfig, Manifest } from '../types/manifest.ts';
import type { OciImageConfig } from '../types/registry.ts';
import { Builder, rootAttributes } from './builder.ts';
import { DEFAULT_CHUNK_SIZE, packLayer } from './pack.ts';
import { DEFAULT_BOOT_PART_SIZE, writeBootBundle } from './boot.ts';
import { profileImage } from './profile.ts';
import { formatReference, parseReference } from './reference.ts';
import { RegistryClient } from './registry.ts';

/**
 * Build a micro-image from an image in a registry: resolve linux/arm64, download and verify the
 * layers into the cache, merge them into one erofs image in the builder VM, and write the image
 * directory (manifest, layer index, chunks).
 *
 * @param ref - An image reference, such as `postgres:17-alpine`.
 * @param options - Output directory, cache, chunk size, registry settings.
 * @returns The manifest, the step timings and the sizes.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a bad reference or no linux/arm64 image,
 *   `ERR_REGISTRY`, `ERR_RATE_LIMIT` or `ERR_DIGEST` from the registry, `ERR_VM` from the builder.
 * @example
 * const result = await build('node:24-alpine', { outDir: './images/node' });
 */
export async function build(ref: string, options: BuildOptions): Promise<BuildResult> {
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
  const result = await buildFromLayers(
    {
      tars,
      config: image.config.config,
      name,
      tag: reference.tag,
      source: { type: 'oci', ref: formatReference(reference), digest: image.digest },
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
 * Build a micro-image from layer tars already on disk.
 *
 * @param input - The tars, the OCI config, the image's name and source.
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
  // the builder's start (toolbox and VM) is part of the build step, so that no time goes unreported
  let builder = options.builder;
  try {
    const { ms: buildMs } = await step(options, 'build', async () => {
      builder ??= await Builder.start({
        cacheDir,
        toolboxMirrors: options.toolboxMirrors,
        log: options.log,
      });
      await builder.image(input.tars, await rootAttributes(input.tars), erofs);
    });
    const { value: packed, ms: packMs } = await step(options, 'pack', () =>
      packLayer(erofs, outDir, options.chunkSize ?? DEFAULT_CHUNK_SIZE, options.zstdLevel),
    );
    const manifest: Manifest = parseManifest({
      schema: 1,
      name: input.name,
      ...(input.tag ? { tag: input.tag } : {}),
      arch: 'aarch64',
      ...(input.source ? { source: input.source } : {}),
      layers: [{ digest: packed.digest, role: 'app', size: packed.size }],
      config: imageConfig(input.config),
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
    await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const timings: Record<string, number> = { build: buildMs, pack: packMs };
    if (options.probe && options.profile !== false) {
      // one start of the image: its memory, and the chunks it reads for the boot bundles
      const { value: measured, ms } = await step(options, 'profile', () =>
        profileImage(outDir, options.profileEnv, options.profileCmd),
      );
      timings.profile = ms;
      if (!options.memoryMiB)
        manifest.profile = { ...manifest.profile, memoryMiB: measured.memoryMiB };
      const partSize = options.bootPartSize ?? DEFAULT_BOOT_PART_SIZE;
      if (partSize > 0) {
        for (const [i, layer] of manifest.layers.entries()) {
          const boot = await writeBootBundle(outDir, measured.readOrder[i] ?? [], partSize);
          if (boot) layer.boot = boot;
        }
      }
      await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    return {
      dir: outDir,
      manifest,
      timings,
      sizes: { image: packed.size, chunksCompressed: packed.compressedBytes },
    };
  } finally {
    await rm(join(outDir, '.work'), { recursive: true, force: true });
    if (!options.builder) await builder?.close();
  }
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
