import type { Image } from './image.ts';
import type { ChunkCache, ChunkStore, LoadImageOptions } from './chunks.ts';
import type { ImageResolver } from './resolver.ts';
import type { Probe } from './probe.ts';
import type { KernelFs, VmNet } from './vm.ts';
import type { Volume } from './volume.ts';

/** What differs between Node and the browser. */
export interface Platform {
  /** The bytes of `guest/unc-helper.aarch64`. */
  helper(): Promise<Uint8Array>;
  /** Load an image from a reference, a URL or (Node) a directory, as the entry's `loadImage()` does. */
  loadImage(ref: string, options: LoadImageOptions): Promise<Image>;
  /** A directory of the host as a file system, for host volumes (Node only). */
  hostDirFs?(path: string): Promise<KernelFs>;
}

/** Options for `createRuntime()`. */
export interface RuntimeOptions {
  /**
   * Images to load before the first `run()`: images, or references (`gh:user/repo/path#v1`, a
   * URL, on Node a directory). `run()` also takes images and references that are not listed here.
   */
  images?: Array<Image | Promise<Image> | string>;
  /** Resolvers for references, tried before the built-in ones (`gh:`, `gh-pages:`, `jsdelivr:`, `npm:`). */
  resolvers?: ImageResolver[];
  /** The store for images this runtime loads by reference. Default: as `loadImage()`'s. */
  store?: ChunkStore;
  /** The cache of decompressed chunks for images this runtime loads by reference. Default: the shared one. */
  cache?: ChunkCache;
  /** Gets what a resolver warns about for images loaded by reference. Default: `console.warn`. */
  onWarning?: (message: string) => void;
  /** A token for private images this runtime loads by reference (Node only; see `LoadImageOptions.auth`). */
  auth?: { token: string };
  /**
   * Guest memory in MiB. The guest's page cache fills what it reads and the host never gets a
   * page back, so in a browser this is in effect the bound of the tab's memory for the VM.
   * Default: the sum of `profile.memoryMiB` of the images given in `images`, when every one of
   * them has it; else 1024.
   */
  memoryMiB?: number;
  /**
   * Run the VM in a worker (a Web Worker in browsers, a worker thread on Node), so a busy guest
   * never blocks this thread. The layers are still served from this thread. Default false.
   */
  worker?: boolean;
  /** Outbound network for the guest, an unkernel network backend such as `directBackend()`. Default: none. */
  net?: VmNet;
  /** Diagnostics from the VM. Default: ignored. */
  log?: (message: string) => void;
}

/** Options for `rt.run()`. */
export interface RunOptions {
  /** Container name, unique in the runtime; other containers reach it under this host name. Default: from the image. */
  name?: string;
  /** Added to the image's environment. */
  env?: Record<string, string>;
  /** Replaces the image's entrypoint. */
  entrypoint?: string[];
  /** Replaces the image's command. */
  cmd?: string[];
  /** Working directory. Default: the image's. Created for the container's user if the image lacks it. */
  workdir?: string;
  /** user, uid, user:group or uid:gid, looked up in the container's /etc/passwd and /etc/group. Default: the image's. */
  user?: string;
  /**
   * Run a small init as PID 1 that forwards signals to the command and reaps orphaned processes.
   * Default true, unlike Docker: without it, a command that installs no SIGTERM handler ignores
   * `stop()` until the timeout. Pass false for images that bring their own init.
   */
  init?: boolean;
  /** Readiness probe for `ready()`. Default: the image's, else TCP on its first port. */
  probe?: Probe | string;
  /**
   * Volumes, by the absolute path they appear at in the container: `tmpfsVolume()`,
   * `memoryVolume()`, or on Node `hostVolume(dir)`. Each is owned by the container's user
   * (read-only ones as they are).
   */
  volumes?: Record<string, Volume>;
}

/** A layer mounted in the guest, shared by the containers that use it. */
export interface MountedLayer {
  users: number;
  unmount: () => Promise<void>;
}
