// `untainer build --snapshot`: the image started once more, as its probe started it, saved with its
// container ready, for a warm start (`createRuntime({ warmStart: true })`).
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { UntainerError } from '../core/errors.ts';
import { createRuntime, loadImage } from '../node.ts';
import type { LayerSource } from '../types/layer.ts';
import type { SnapshotInfo } from '../types/manifest.ts';
import type { LayerIndex } from '../types/pack.ts';
import type { RuntimeCreateOptions } from '../types/runtime.ts';

/** The snapshot's file in the image directory. */
export const SNAPSHOT_FILE = 'snapshot.zst';

/** How long after its probe passed a resume keeps reading what it needs (about 230 ms measured). */
const RESUME_SETTLE_MS = 1500;

/**
 * Start the image in a VM of the memory it records, its container in a session of its own, wait
 * until its probe passes, and save the VM: the snapshot's file is written into the image
 * directory, and what the manifest records of it is returned.
 *
 * @param dir - The image directory, its manifest written.
 * @param memoryMiB - The VM's memory: the image's recorded memory.
 * @param env - Environment for the start (as the probe's start had it).
 * @param cmd - A command instead of the image's.
 * @returns The manifest's `snapshot`.
 * @throws {UntainerError} `ERR_PROBE_TIMEOUT` or `ERR_CONTAINER_EXITED` when the image does not get
 *   ready, `ERR_VM` when the VM cannot be saved.
 */
export async function snapshotImage(
  dir: string,
  memoryMiB: number | undefined,
  env: Record<string, string> = {},
  cmd?: string[],
): Promise<SnapshotInfo> {
  const image = await loadImage(dir);
  const options: RuntimeCreateOptions = { images: [image], memoryMiB, logged: true };
  const rt = await createRuntime(options);
  let saved: Awaited<ReturnType<typeof rt.snapshot>>;
  try {
    const container = await rt.run(image, {
      ...(Object.keys(env).length ? { env } : {}),
      ...(cmd?.length ? { cmd } : {}),
    });
    await container.ready({ timeout: 300_000 });
    saved = await rt.snapshot();
  } finally {
    await rt.shutdown({ timeout: 2000 }).catch(() => {});
  }
  const compressed = zstdCompressSync(saved.vm.bytes);
  await writeFile(join(dir, SNAPSHOT_FILE), compressed);
  return {
    file: SNAPSHOT_FILE,
    bytes: compressed.length,
    size: saved.vm.bytes.length,
    sha256: createHash('sha256').update(saved.vm.bytes).digest('hex'),
    ...saved.info,
  };
}

/**
 * Resume the image's snapshot once and record the chunks it reads: through its probe, the
 * profile script as the profiling start ran it (the first work after a resume), and a moment
 * after. The snapshot drops the page cache, so a resumed guest reads pages a cold start never
 * needed, which the boot bundle does not hold.
 *
 * @param dir - The image directory, its manifest written with its `snapshot`.
 * @param env - Environment of the snapshot's container (as `snapshotImage()` was given it).
 * @param cmd - Its command, if not the image's.
 * @param script - The build's profile script, run in the container once it is ready.
 * @returns The chunks read, by layer index, each sorted.
 * @throws {UntainerError} `ERR_VM` when the snapshot does not resume or the script fails, and
 *   what `ready()` throws.
 */
export async function resumeReads(
  dir: string,
  env: Record<string, string> = {},
  cmd?: string[],
  script?: string,
): Promise<number[][]> {
  const image = await loadImage(dir);
  const read = image.manifest.layers.map(() => new Set<number>());
  const layers = await Promise.all(
    image.layers.map(async (layer, i): Promise<LayerSource> => {
      const hex = image.manifest.layers[i]!.digest.slice('sha256:'.length);
      const index = JSON.parse(
        await readFile(join(dir, 'layers', `${hex}.json`), 'utf8'),
      ) as LayerIndex;
      return Object.assign(Object.create(layer) as LayerSource, {
        size: layer.size,
        read: (offset: number, length: number) => {
          const last = Math.floor((offset + Math.max(length, 1) - 1) / index.chunkSize);
          for (let c = Math.floor(offset / index.chunkSize); c <= last; c++) read[i]!.add(c);
          return layer.read(offset, length);
        },
      });
    }),
  );
  const recorded = { ...image, layers };
  const log: string[] = [];
  const rt = await createRuntime({ images: [recorded], warmStart: true, log: (l) => log.push(l) });
  try {
    const cold = log.find((l) => l.startsWith('warm start:'));
    if (cold) throw new UntainerError('ERR_VM', `the snapshot did not resume: ${cold}`);
    const container = await rt.run(recorded, {
      ...(Object.keys(env).length ? { env } : {}),
      ...(cmd?.length ? { cmd } : {}),
    });
    await container.ready({ timeout: 300_000 });
    if (script) {
      const r = await container.exec('/bin/sh', ['-c', script], { env });
      if (r.exitCode !== 0) {
        throw new UntainerError(
          'ERR_VM',
          `the profile script failed after the resume (exit code ${r.exitCode}): ${r.stderr.trim().slice(-500)}`,
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, RESUME_SETTLE_MS));
  } finally {
    await rt.shutdown({ timeout: 2000 }).catch(() => {});
  }
  return read.map((set) => [...set].sort((a, b) => a - b));
}
