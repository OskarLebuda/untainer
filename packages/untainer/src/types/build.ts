/** Owner, mode and mtime of an image's root directory. */
export interface RootAttributes {
  uid: number;
  gid: number;
  /** Permission bits. */
  mode: number;
  /** Seconds since the epoch. */
  mtime: number;
}

/** Options of the builder VM. */
export interface BuilderOptions {
  /** Cache directory, for the toolbox packages. */
  cacheDir: string;
  /** Mirrors for the toolbox packages. */
  toolboxMirrors?: string[];
  /** Guest memory in MiB. The layer images and the result live in guest memory. Default 3072. */
  memoryMiB?: number;
  /** Diagnostics from the VM. */
  log?: (message: string) => void;
}
