/** One Alpine package of the build toolbox, pinned by version and checksum. */
export interface ToolboxPackage {
  /** Alpine repository: `main` or `community`. */
  repo: 'main' | 'community';
  name: string;
  version: string;
  /** SHA-256 of the `.apk` file, hex. */
  sha256: string;
}

/** A file of the toolbox, as the guest will see it under the toolbox mount. */
export interface ToolboxFile {
  /** Path relative to the toolbox root, such as `usr/bin/mkfs.erofs`. */
  path: string;
  type: 'file' | 'symlink';
  mode: number;
  /** Content of a regular file. */
  data?: Uint8Array;
  /** Target of a symlink. */
  target?: string;
}

/** Where to get the toolbox packages. */
export interface ToolboxOptions {
  /** Cache directory; packages live in `apks/`. */
  cacheDir: string;
  /** Base URLs of mirrors that hold the `.apk` files flat, tried after Alpine's CDN and before `TOOLBOX_MIRROR`. */
  mirrors?: string[];
  /** Replaces the global fetch, for tests. */
  fetch?: typeof fetch;
}
