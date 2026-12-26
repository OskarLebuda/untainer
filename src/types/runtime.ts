import type { Image } from './image.ts';
import type { ChunkCache, ChunkStore, LoadImageOptions } from './chunks.ts';
import type { ImageResolver } from './resolver.ts';
import type { UntainerPlugin } from './plugin.ts';
import type { Probe } from './probe.ts';
import type { KernelFs, VmKernel, VmNet } from './vm.ts';
import type { Volume } from './volume.ts';

/** What differs between Node and the browser. */
export interface Platform {
  /** The bytes of `guest/unc-helper.aarch64`. */
  helper(): Promise<Uint8Array>;
  /** Load an image from a reference, a URL or (Node) a directory, as the entry's `loadImage()` does. */
  loadImage(ref: string, options: LoadImageOptions): Promise<Image>;
  /** A directory of the host as a file system, for host volumes (Node only). */
  hostDirFs?(path: string): Promise<KernelFs>;
  /**
   * The persistent disk of this name, as a disk for the VM (an unkernel disk spec, kept opaque),
   * held for this runtime until `release()`.
   */
  disk?(name: string): Promise<{ spec: unknown; release(): void }>;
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
   * Run the VM in a worker (a Web Worker in browsers, a worker thread on Node), so a busy guest,
   * or a guest kernel that loops, never blocks this thread; the layers are still served from
   * this thread. Default: in a worker, except with a network that lives on this thread (a
   * `policyBackend()` network or an unkernel backend object), where the VM runs on this thread
   * instead; `worker: true` with such a network is `ERR_UNSUPPORTED`. On Node,
   * `UNTAINER_WORKER=0` in the environment makes this thread the default.
   */
  worker?: boolean;
  /**
   * Outbound network for the guest: `directBackend()` or `policyBackend()` on Node,
   * `wispBackend()` in a browser, or an unkernel network backend. Default: none.
   */
  net?: VmNet;
  /**
   * The guest kernel to boot, for one you built yourself (a driver of your own, another
   * configuration): its URL (relative to the page; on Node also a path), its bytes, a `Response`
   * or a compiled `WebAssembly.Module`. It has to be a bundle like the package's `unkernel.wasm`,
   * with its root file system, built from the unkernel version this package depends on. For a
   * URL the browser asks its server on every load whether the file changed, so a kernel rebuilt
   * in place is seen. Default: the kernel in the unkernel package.
   */
  kernel?: VmKernel;
  /** Diagnostics from the VM. Default: ignored. */
  log?: (message: string) => void;
  /**
   * A persistent disk for `diskVolume()`s: an ext4 file system that outlives the runtime. In a
   * browser it is kept in the origin's IndexedDB, on Node in a file under
   * `~/.cache/untainer/disks/`. One runtime at a time has a disk (`ERR_UNSUPPORTED` for another).
   */
  disk?: { name: string };
  /**
   * The memory guard in the guest (a small program started with the VM), as earlyoom on a Linux
   * host: when the guest's MemAvailable stays under `belowKiB` for `forMs` while tasks stall on
   * memory, it has the kernel kill the largest process at once, instead of letting the kernel
   * reclaim memory for minutes before it gives up. Its heartbeat also tells the runtime that the
   * guest still runs. The kill is reported as the kernel's own (`oomKilled`, `ERR_OOM`).
   * Default: on, with `{ belowKiB: 8192, forMs: 1000 }`; `false` turns it off (for tests).
   */
  memoryGuard?: false | { belowKiB?: number; forMs?: number };
  /**
   * Plugins (`definePlugin()` of `untainer/kit`): their resolvers come after `resolvers`, the last
   * one's store is used unless `store` is given, and their runtime hooks apply in this order.
   */
  plugins?: UntainerPlugin[];
  /**
   * Experimental. Resume the image's snapshot (`untainer build --snapshot`) instead of booting:
   * the VM comes back with the image's container running and ready, and the first
   * `rt.run(image)` returns that container when it asks for it (no options, or `name`, `init`,
   * `env`, `user` and `workdir` as the snapshot's container had them; `cmd` and `entrypoint` only
   * for a snapshot made with that command). A run
   * that asks for something else stops it and starts cold in the same VM, as on a runtime that
   * booted: a warm start never changes what a call gives. It applies when `images` is that
   * one image and nothing given differs from the snapshot (`memoryMiB` other than its, `net`,
   * `disk`, `kernel` or `memoryGuard`), on the same kernel build (its fingerprint and memory
   * width) and the same guest files; otherwise the runtime boots as without it.
   *
   * - `true`: always resume, fetching the snapshot's file when the store does not have it. A
   *   first visit fetches it (tens of MB) besides what a cold start reads.
   * - `'auto'`: resume when the file is at hand (an image in a directory, or a store that has
   *   it); otherwise boot, and once the container is first ready (its first `ready()` that
   *   passes) fetch the file into the store in the background, for the next start. The fetch
   *   stops at `shutdown()`, and a damaged stored copy boots and is fetched again. Nothing is
   *   fetched before ready.
   *
   * The file is kept in the store as chunks are, checked against its hash when read. Each
   * resume rekeys the guest kernel's random generator from the host's randomness and has the
   * host's clock; what the container's processes drew or made before the snapshot (their own
   * random state, keys, ids) is the same in every resume (see
   * [Security](/concepts/security#snapshots)). Default false.
   */
  warmStart?: boolean | 'auto';
}

/** Internal options of `Runtime.create()`, besides `RuntimeOptions`. */
export interface RuntimeCreateOptions extends RuntimeOptions {
  /**
   * Start every container in a session of its own, its output and exit status in files of the
   * guest, so that the VM can be saved with it running (`untainer build --snapshot`).
   */
  logged?: boolean;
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
  /**
   * Readiness probe for `ready()`. Default, when the image's own command runs: the image's, else
   * TCP on its first port; with `cmd` or `entrypoint`: none (ready once started).
   */
  probe?: Probe | string;
  /**
   * Volumes, by the absolute path they appear at in the container: `tmpfsVolume()`,
   * `memoryVolume()`, or on Node `hostVolume(dir)`. Each is owned by the container's user
   * (read-only ones as they are).
   */
  volumes?: Record<string, Volume>;
  /**
   * The TCP ports the container listens on. Containers share the VM's network, so a port one
   * container holds is refused to another (`ERR_PORT_IN_USE`, before it starts). Default: the
   * image's exposed ports when it runs its own command, none when `cmd` or `entrypoint` replaces it.
   */
  ports?: number[];
}

/** One service of `rt.up()`: an image, how to run it, and the services it needs first. */
export interface ServiceOptions extends Omit<RunOptions, 'name'> {
  /** The image: a name the runtime knows, a reference, or an `Image`. */
  image: string | Image;
  /** Services that must be ready (their probes passed) before this one starts. */
  dependsOn?: string[];
}

/** A layer mounted in the guest, shared by the containers that use it. */
export interface MountedLayer {
  users: number;
  unmount: () => Promise<void>;
}
