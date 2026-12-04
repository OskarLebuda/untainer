/**
 * Where a container path's files live, made by `tmpfsVolume()`, `memoryVolume()` or (Node)
 * `hostVolume()`, and given to `rt.run({ volumes: { '/path': volume } })`.
 */
export interface Volume {
  /** `tmpfs`: in the guest's memory, one per container; `memory`: a file system in this process's memory, shared by every container it is given to; `host`: a directory on the host (Node); `disk`: a directory of the runtime's persistent disk. */
  readonly kind: 'tmpfs' | 'memory' | 'host' | 'disk';
  /** tmpfs: the most it may hold, in MiB. Default: half the guest's memory, as Linux does. */
  readonly sizeMiB?: number;
  /** host: the directory, absolute. */
  readonly path?: string;
  /** disk: the volume's name on the disk. */
  readonly name?: string;
  /** The container cannot write it. */
  readonly readOnly?: boolean;
  /** memory: its file system (an unkernel `Fs`, kept opaque). */
  readonly fs?: unknown;
}
