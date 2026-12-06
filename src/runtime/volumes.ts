import { UntainerError } from '../core/errors.ts';
import { Vm } from './vm.ts';

/** Names of disks and of volumes on them: they name files and directories. */
export const DISK_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
import type { KernelFs } from '../types/vm.ts';
import type { Volume } from '../types/volume.ts';

/**
 * A tmpfs for a container path: in the guest's memory, empty at each start, gone when the
 * container exits. Owned by the container's user.
 *
 * @param options - `sizeMiB`: the most it may hold (default: half the guest's memory).
 * @returns The volume.
 */
export function tmpfsVolume(options: { sizeMiB?: number } = {}): Volume {
  return { kind: 'tmpfs', ...(options.sizeMiB ? { sizeMiB: options.sizeMiB } : {}) };
}

/**
 * A file system in this process's memory (in a browser, the tab's): it outlives the containers it
 * is given to, which share it, and is gone with the process. Owned by the container's user.
 *
 * @param options - `readOnly`: the containers cannot write it.
 * @returns The volume.
 */
export function memoryVolume(options: { readOnly?: boolean } = {}): Volume {
  return { kind: 'memory', fs: Vm.memoryFs(), ...(options.readOnly ? { readOnly: true } : {}) };
}

/**
 * A directory of the runtime's persistent disk (`createRuntime({ disk })`), kept by name: what a
 * container writes there is there for the next container and the next runtime with the disk. In
 * a browser it lives in the origin's IndexedDB, on Node in the disk's file. Owned by the
 * container's user, as Linux keeps owners there.
 *
 * @param name - Its name on the disk: letters, digits, `.`, `_` and `-`.
 * @param options - `readOnly`: the containers cannot write it.
 * @returns The volume.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for another name.
 */
export function diskVolume(name: string, options: { readOnly?: boolean } = {}): Volume {
  if (!DISK_NAME.test(name)) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `a disk volume's name is letters, digits, ., _ and -, not ${JSON.stringify(name)}`,
    );
  }
  return { kind: 'disk', name, ...(options.readOnly ? { readOnly: true } : {}) };
}

/**
 * A file system whose files belong to the user a container chowns its root to, where the
 * backend has no owners of its own (a host directory: its files belong to the host's user, which
 * the guest does not know). A chown of the root sets the owner of every file; other chowns, and
 * the rest of each attribute change, go through.
 *
 * @param fs - The file system.
 * @returns It, with owners.
 */
export function ownedFs(fs: KernelFs): KernelFs {
  let owner: { uid: number; gid: number } | undefined;
  // every method of the file system, bound to it (it may keep private state), then two replaced
  const wrapped = {} as Record<string, unknown>;
  for (const name of [
    'getattr',
    'readdir',
    'open',
    'create',
    'mkdir',
    'symlink',
    'readlink',
    'remove',
    'rename',
    'link',
    'setattr',
    'statfs',
    'close',
  ] as const) {
    const method = fs[name] as ((...args: unknown[]) => unknown) | undefined;
    if (method) wrapped[name] = method.bind(fs);
  }
  const result = wrapped as unknown as KernelFs;
  result.getattr = async (path) => {
    const attr = await fs.getattr(path);
    return owner ? { ...attr, uid: owner.uid, gid: owner.gid } : attr;
  };
  if (fs.setattr) {
    const setattr = fs.setattr.bind(fs);
    result.setattr = async (path, attr) => {
      const { uid, gid, ...rest } = attr;
      if (uid !== undefined || gid !== undefined) {
        const now = owner ?? { uid: 0, gid: 0 };
        owner = { uid: uid ?? now.uid, gid: gid ?? now.gid };
      }
      if (Object.keys(rest).length) await setattr(path, rest);
    };
  }
  return result;
}
