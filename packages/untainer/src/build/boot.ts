import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeBootPart } from '../core/boot.ts';
import type { BootPartEntry } from '../types/boot.ts';
import type { BootBundleRef } from '../types/manifest.ts';

/** Default largest boot bundle part: 4 MiB. */
/**
 * The largest a base may be, compressed, for its boot bundle to hold all of it (so that the
 * first image over it brings it for the others). A larger base bundles only its own start, and
 * images over it list the base chunks their start reads (`layers[].prefetch`) instead.
 */
export const WHOLE_BASE_LIMIT = 8 * 1024 * 1024;

export const DEFAULT_BOOT_PART_SIZE = 4 * 1024 * 1024;

/**
 * Write a layer's boot bundle: its chunks that a start read, in the order it first read them,
 * packed into parts of at most `partSize` bytes (a chunk larger than that gets a part of its
 * own), each written as `boot/<sha256 of the part>.bin`.
 *
 * @param outDir - The image directory, with its chunks written.
 * @param readOrder - The chunks' hashes, in read order.
 * @param partSize - The largest a part may be, in bytes.
 * @returns The layer's `boot` for the manifest, or undefined when the start read nothing.
 * @throws {Error} When a chunk file cannot be read.
 */
export async function writeBootBundle(
  outDir: string,
  readOrder: readonly string[],
  partSize: number,
): Promise<BootBundleRef | undefined> {
  if (readOrder.length === 0) return undefined;
  const parts: BootPartEntry[][] = [[]];
  let size = 0;
  for (const hash of readOrder) {
    const data = new Uint8Array(
      await readFile(join(outDir, 'chunks', hash.slice(0, 2), `${hash}.zst`)),
    );
    if (size > 0 && size + data.length > partSize) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push({ hash, data });
    size += data.length;
  }
  await mkdir(join(outDir, 'boot'), { recursive: true });
  const refs: BootBundleRef['parts'] = [];
  for (const entries of parts) {
    const bytes = encodeBootPart(entries);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(outDir, 'boot', `${hash}.bin`), bytes);
    refs.push({ hash, size: bytes.length });
  }
  return { partSize, parts: refs };
}
