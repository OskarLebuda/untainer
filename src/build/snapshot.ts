// `untainer build --snapshot`: the image started once more, as its probe started it, saved with its
// container ready, for a warm start (`createRuntime({ warmStart: true })`).
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createRuntime, loadImage } from '../node.ts';
import type { SnapshotInfo } from '../types/manifest.ts';
import type { RuntimeCreateOptions } from '../types/runtime.ts';

/** The snapshot's file in the image directory. */
export const SNAPSHOT_FILE = 'snapshot.zst';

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
