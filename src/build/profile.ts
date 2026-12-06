import { isUntainerError, UntainerError } from '../core/errors.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createChunkCache, createRuntime, loadImage } from '../node.ts';
import { nodeDecoder } from './decoder.ts';
import { chunkedLayer } from '../runtime/chunked.ts';
import type { LayerIndex } from '../types/pack.ts';
import type { MemoryProfile } from '../types/build.ts';

/** Guest memory while the image is measured: room enough that the measurement does not hit a limit. */
const PROFILE_MEMORY_MIB = 1024;

/** The unit in which reads are recorded: erofs' block size. */
export const PROFILE_BLOCK = 4096;

/** The steps the peak is rounded up to before it is doubled, in MiB. */
const PEAK_STEP_MIB = 32;

/**
 * The guest memory to record for an image whose starts peaked at `peakMiB` (MemTotal -
 * MemAvailable, the highest of every start the build made): the peak rounded up to 32 MiB,
 * twice that, plus 32 MiB. The peak varies by a few MiB from start to start (postgres:17-alpine:
 * 77 to 85 over ten builds, untainer-spec/docs/findings.md, "Memory a build records"); rounded to a coarse step
 * first, ten builds record the same memory, and the manifest stays reproducible. Measured floors
 * (untainer-spec/docs/findings.md, "The smallest guest memory"): node:24-alpine started with 48 MiB,
 * postgres:17-alpine with 96 but not 88; this records 96 and 224 MiB.
 *
 * @param peakMiB - The peak, in MiB.
 * @returns The memory to record, in MiB.
 */
export function memoryFor(peakMiB: number): number {
  return 2 * Math.ceil(peakMiB / PEAK_STEP_MIB) * PEAK_STEP_MIB + 32;
}

/**
 * Start a built image in a VM until its probe passes (and 2 s more), sampling the guest's
 * MemTotal - MemAvailable every 100 ms (the memory the start needed without page cache), and
 * recording which chunks of each layer it reads, in the order it first reads them (for the boot
 * bundle), and which 4 KiB blocks (for the layout of the image).
 *
 * @param dir - The image directory, with a probe in its manifest.
 * @param env - Environment for the start (for example a password the image requires).
 * @param cmd - A command instead of the image's.
 * @param script - A shell script run in the container once its probe passes (a profile under
 *   load: queries, requests); it must exit 0.
 * @returns The peak, the memory to record, and the read order of each layer's chunks and blocks.
 * @throws {UntainerError} `ERR_PROBE_TIMEOUT` or `ERR_CONTAINER_EXITED` when the image does not get
 *   ready, `ERR_VM` when the VM fails, `ERR_SLIM` (with `layer` and `chunkOffset`) at once when
 *   the start reads a chunk that `--slim` removed.
 */
export async function profileImage(
  dir: string,
  env: Record<string, string> = {},
  cmd?: string[],
  script?: string,
): Promise<MemoryProfile> {
  // which chunks the start reads, in the order it first reads them, layer by layer
  const order: Array<Set<string>> = [];
  const blocks: Array<Set<number>> = [];
  // a read of a chunk that --slim removed ends the start at once, with where it was
  let stop!: (error: unknown) => void;
  const stopped = new Promise<never>((_, reject) => (stop = reject));
  stopped.catch(() => {});
  const loaded = await loadImage(dir);
  const image = {
    manifest: loaded.manifest,
    layers: await Promise.all(
      loaded.manifest.layers.map(async (layer, i) => {
        const seen = new Set<string>();
        order[i] = seen;
        const index = JSON.parse(
          await readFile(
            join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.json`),
            'utf8',
          ),
        ) as LayerIndex;
        const read = new Set<number>();
        blocks[i] = read;
        const source = chunkedLayer({
          layer,
          index,
          source: {
            fetchChunk: async (_l, hash) => {
              seen.add(hash);
              return new Uint8Array(
                await readFile(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`)),
              );
            },
          },
          decoder: nodeDecoder,
          cache: createChunkCache(),
        });
        return {
          ...source,
          size: source.size,
          read(offset: number, length: number) {
            const end = Math.min(offset + length, source.size);
            for (let b = Math.floor(offset / PROFILE_BLOCK); b * PROFILE_BLOCK < end; b++) {
              read.add(b);
            }
            return source.read(offset, length).catch((error: unknown) => {
              if (isUntainerError(error, 'ERR_SLIM')) {
                stop(Object.assign(error, { layer: i }));
              }
              throw error;
            });
          },
        };
      }),
    ),
  };
  const rt = await createRuntime({ images: [image], memoryMiB: PROFILE_MEMORY_MIB });
  let peak = 0;
  let sampling = true;
  /**
   * Read /proc/meminfo every 100 ms until sampling stops.
   *
   * @returns A promise that settles once sampling stopped.
   */
  const sample = async () => {
    while (sampling) {
      const r = await rt.vm
        .exec('/bin/cat', ['/proc/meminfo'], { user: 'root' })
        .catch(() => undefined);
      if (r) {
        /**
         * A field of /proc/meminfo.
         *
         * @param name - The field.
         * @returns Its value in KiB, 0 when it is missing.
         */
        const kib = (name: string) =>
          Number(
            r.stdout
              .split('\n')
              .find((l) => l.startsWith(`${name}:`))
              ?.split(/\s+/)[1] ?? 0,
          );
        peak = Math.max(peak, (kib('MemTotal') - kib('MemAvailable')) / 1024);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const sampler = sample();
  try {
    const container = await Promise.race([
      rt.run(image, { env, ...(cmd?.length ? { cmd } : {}) }),
      stopped,
    ]);
    await Promise.race([container.ready({ timeout: 300_000 }), stopped]);
    if (script) {
      // the start under load: what the script makes the application read and take counts too
      const r = await Promise.race([container.exec('/bin/sh', ['-c', script], { env }), stopped]);
      if (r.exitCode !== 0) {
        throw new UntainerError(
          'ERR_VM',
          `the profile script failed (exit code ${r.exitCode}): ${r.stderr.trim().slice(-500)}`,
        );
      }
    }
    // what the image does right after it is ready counts too
    await new Promise((resolve) => setTimeout(resolve, 2000));
  } catch (error) {
    throw error instanceof UntainerError
      ? error
      : new UntainerError('ERR_VM', `profiling failed: ${(error as Error).message}`, {
          cause: error,
        });
  } finally {
    sampling = false;
    await sampler;
    await rt.shutdown({ timeout: 2000 });
  }
  const peakMiB = Math.ceil(peak);
  return {
    peakMiB,
    memoryMiB: memoryFor(peakMiB),
    readOrder: order.map((s) => [...s]),
    blockOrder: blocks.map((s) => [...s]),
  };
}
