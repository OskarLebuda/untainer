import { readFileSync } from 'node:fs';
import { bundledKernelUrl } from 'unkernel/node';

/** What `markedKernel()` puts in the kernel's banner, as `/proc/version` shows it. */
export const MARK = '(untainer@untainer)';

/**
 * A kernel that tells itself apart from the package's: the same file with another builder's name
 * in its banner, of the same length.
 *
 * @returns Its bytes.
 * @throws {Error} When the banner no longer names the builder this replaces.
 */
export function markedKernel(): Uint8Array<ArrayBuffer> {
  const kernel = readFileSync(bundledKernelUrl);
  let changed = 0;
  for (let at = 0; (at = kernel.indexOf('(unkernel@unkernel)', at)) >= 0; changed++) {
    at += kernel.write(MARK, at);
  }
  if (!changed) throw new Error('no (unkernel@unkernel) in the kernel');
  return new Uint8Array(kernel);
}
