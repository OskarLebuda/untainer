// The adapter's Node side: what only `unkernel/node` has. The Node entry imports it and hands it
// to the runtime; nothing the browser entry reaches may, or a page's bundler would follow it into
// `node:` modules, dynamic import or not.
import {
  bundledBoot,
  bundledKernelUrl,
  createImageFromKwsparse,
  directBackend,
  loadKernelModule,
  nodeFs,
  type DiskSpec,
} from 'unkernel/node';
import { UntainerError } from '../core/errors.ts';
import type { KernelFs, NetBackend } from '../types/vm.ts';

/**
 * A disk file: the spec for `Vm.boot()`, and when the file does not exist, the file, made from
 * the ext4 template the bundled kernel carries (sparse: a few KiB on the host's disk).
 *
 * @param path - The file.
 * @param exists - Whether it exists already.
 * @returns The disk spec for `Vm.boot()`.
 * @throws {UntainerError} `ERR_VM` when the kernel carries no template.
 */
export async function fileDisk(path: string, exists: boolean): Promise<unknown> {
  if (!exists) {
    const template = bundledBoot(await loadKernelModule(bundledKernelUrl)).datadisk;
    if (!template) throw new UntainerError('ERR_VM', 'the kernel carries no data disk template');
    await createImageFromKwsparse(path, template);
  }
  return { kind: 'file', path } satisfies DiskSpec;
}

/**
 * A directory of the host as a file system: unkernel's `nodeFs`.
 *
 * @param dir - The directory.
 * @returns Its file system.
 */
export function hostDirFs(dir: string): KernelFs {
  return nodeFs(dir);
}

/**
 * unkernel's direct network as a backend object, for a policy to wrap.
 *
 * @returns A new backend, for one VM.
 */
export function directNetwork(): NetBackend {
  return directBackend();
}
