import type { Builder } from '../build/builder.ts';
import type { ImageSourceInfo, Manifest } from './manifest.ts';
import type { UntainerPlugin } from './plugin.ts';
import type { OciImageConfig } from './registry.ts';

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
  /**
   * Mirrors for the toolbox packages (base URLs with the `.apk` files flat), tried after Alpine's
   * CDN and before the toolbox release that is always tried last (`toolbox-v1`).
   */
  toolboxMirrors?: string[];
  /** Guest memory in MiB. The layer images and the result live in guest memory. Default 3072. */
  memoryMiB?: number;
  /** Diagnostics from the VM. */
  log?: (message: string) => void;
}

/** Options of `build()` and `buildFromLayers()`. */
export interface BuildOptions {
  /** Directory to write the image to (created; an existing image there is replaced). */
  outDir: string;
  /** Plugins whose build hooks apply, in this order (`definePlugin()` of `untainer/kit`). */
  plugins?: UntainerPlugin[];
  /** Cache for blobs, layer tars and toolbox packages. Default `$XDG_CACHE_HOME/untainer` or ~/.cache/untainer. */
  cacheDir?: string;
  /** Bytes per chunk. Default 256 KiB. */
  chunkSize?: number;
  /**
   * zstd level of the chunks, 1 to 22. Default 3: fast to build. 19 makes chunks about 14%
   * smaller (postgres:17-alpine) for about 50 times the compression time; worth it for images that
   * are published and fetched many times. Readers do not care: any level decodes the same way.
   */
  zstdLevel?: number;
  /** Readiness probe to record in the manifest, such as `tcp:5432`. */
  probe?: string;
  /**
   * Guest memory the image needs, in MiB, to record in the manifest (`profile.memoryMiB`).
   * Default, when there is a probe: measured by starting the image (see `profile`).
   */
  memoryMiB?: number;
  /**
   * With a probe and no `memoryMiB`: start the built image once until the probe passes and record
   * the memory its start needed (`memoryFor()` of the peak of MemTotal - MemAvailable). Default
   * true; false skips it.
   */
  profile?: boolean;
  /**
   * With a probe and the profiling start: lay the image out by that start (`layoutByReads()`):
   * the image is written chunk-based, started once to see which blocks it reads, and those blocks
   * move to the front of its data, so the start needs as few chunks as it can. Default true;
   * false keeps mkfs.erofs' flat layout.
   */
  layout?: boolean;
  /** Called with what the build did not do as asked but could do without, such as the layout. Default `console.warn`. */
  onWarning?: (message: string) => void;
  /** Environment for that start, such as a password the image requires. Not recorded. */
  profileEnv?: Record<string, string>;
  /** The command for that start instead of the image's (a server in a runtime image). Not recorded. */
  profileCmd?: string[];
  /**
   * A shell script run in the container once its probe passes, in every start of the build (a
   * profile under load: queries, requests). What it makes the application read goes into the
   * layout, the boot bundle and what `slim` keeps, the memory it takes into `memoryMiB`; with
   * `snapshot`, also what a resume reads (`snapshot.chunks`). It must exit 0. Not recorded: the
   * runtime's readiness check stays the probe.
   */
  profileScript?: string;
  /**
   * The largest a boot bundle part may be, in bytes; 0 makes none. Boot bundles are made from
   * the profiling start (so only with a probe). Default 4 MiB.
   */
  bootPartSize?: number;
  /**
   * Base images to build over, as image directories (`untainer base` writes them). The one whose
   * source layers (`source.layers`) the image's layers start with, the longest such, becomes the
   * image's bottom layer as it is, and the image keeps only what it adds to it. Default: the
   * images in `<cacheDir>/bases/`; `[]` builds over none.
   */
  bases?: string[];
  /**
   * With a probe and the profiling start: remove the content of files the image does not need.
   * `mode` `files` (the default) keeps whole every file the start read (`trace`, default true)
   * and every path in `keep`; `chunks` keeps only the chunks the start read, so the image can do
   * what its start did and little else. The tree stays whole; reading removed content is
   * `ERR_SLIM`. The image is started once more and must get ready without it.
   */
  slim?: { mode?: SlimMode; keep?: string[]; trace?: boolean };
  /**
   * Experimental. Start the image once more, as its probe starts it, and save the VM with its
   * container ready into the image (`snapshot.zst`, `manifest.snapshot`), for a warm start
   * (`createRuntime({ warmStart: true })`). Needs a probe. The snapshot holds the guest's memory:
   * the start's environment (the image's and `profileEnv`, values in the clear, which
   * `onWarning` names) and anything made before it was ready. Two builds give different
   * snapshots.
   */
  snapshot?: boolean;
  /**
   * Take what the starts found from a saved profile (`profile.json` of an earlier build) instead
   * of starting the image: the same image again, without running its probe. The profile fits
   * only the image it was made from; another one is `ERR_DIGEST`.
   */
  fromProfile?: BuildProfile;
  /** Mark the image's layer as a base (`role: 'base'`), for `untainer base`. */
  asBase?: boolean;
  /** Docker Hub mirrors, used when Docker Hub answers 429. */
  mirrors?: string[];
  /** Registry credentials. */
  credentials?: { username: string; password: string };
  /**
   * Mirrors for the toolbox packages (base URLs with the `.apk` files flat), tried after Alpine's
   * CDN and before the toolbox release that is always tried last (`toolbox-v1`).
   */
  toolboxMirrors?: string[];
  /** A running builder to reuse; otherwise one is started and stopped. */
  builder?: Builder;
  /** Diagnostics. */
  log?: (message: string) => void;
  /** Called when a step starts and when it ends. */
  onProgress?: (event: BuildProgress) => void;
}

/** A step of a build starting or ending. */
export interface BuildProgress {
  step: 'resolve' | 'download' | 'build' | 'pack' | 'profile' | 'layout' | 'slim' | 'snapshot';
  /** `progress` comes between `start` and `done`, while layers download. */
  state: 'start' | 'progress' | 'done';
  /** Milliseconds the step took, on `done`. */
  ms?: number;
  /** Bytes downloaded so far and bytes to download, on `progress`. */
  bytes?: { done: number; total: number };
}

/** What to build when the layers are already on disk. */
export interface LayersInput {
  /** Uncompressed layer tars, bottom first. */
  tars: string[];
  /** The OCI image config's `config` object. */
  config: OciImageConfig['config'];
  name: string;
  tag?: string;
  source?: ImageSourceInfo;
  /** A base image to build over: its directory and manifest (one layer). */
  base?: { dir: string; manifest: Manifest };
}

/** What a build produced, and how long each step took. */
export interface BuildResult {
  dir: string;
  manifest: Manifest;
  /** Milliseconds per step: resolve, download, build, pack. */
  timings: Record<string, number>;
  /**
   * Bytes: the OCI image's compressed layers, the erofs image (over a base: of what the image
   * adds), and its compressed chunks.
   */
  sizes: { ociCompressed?: number; image: number; chunksCompressed: number };
  /** The base image it was built over, if any. */
  base?: { dir: string; name: string };
  /** With `slim`: chunks of the image's own layer removed, and the bytes of the chunk files left. */
  slim?: { removed: number; chunks: number; keptBytes: number };
}

/** What measuring an image's start found. */
export interface MemoryProfile {
  /** The peak of the guest's MemTotal - MemAvailable during the start, in MiB. */
  peakMiB: number;
  /** The memory recorded for it (`memoryFor(peakMiB)`), in MiB. */
  memoryMiB: number;
  /** For each layer, the hashes of the chunks the start read, in the order it first read them. */
  readOrder: string[][];
  /** For each layer, the 4 KiB blocks the start read, in the order it first read them. */
  blockOrder: number[][];
}

/** What `layoutByReads()` made of an image. */
export interface ReadLayout {
  /** The image, laid out. */
  image: Uint8Array;
  /** The first block of file data; the blocks before it are metadata. */
  dataStart: number;
  /** Blocks of file data. */
  dataBlocks: number;
  /** Blocks of file data the start reads, now at the front of the data area. */
  readDataBlocks: number;
}

/**
 * What a build's starts found, written as `profile.json` next to the manifest. With it a build
 * makes the same image again without starting it (`fromProfile`, `untainer build --profile`).
 */
export interface BuildProfile {
  schema: 1;
  /** `sha256:` of the image's own layer as built, before the layout: the image the profile fits. */
  built: string;
  /** The blocks of that layer the first start read, ascending: the layout. Empty without one. */
  blocks: number[];
  /** Hashes of the chunks of the finished layer the second start read, in read order: the boot bundle, and what `--slim` keeps. */
  readOrder: string[];
  /** The blocks of the finished layer the second start read, ascending: what `--slim` keeps whole. */
  readBlocks?: number[];
  /** Over a base: hashes of the base's chunks the second start read, in read order (its prefetch). */
  baseReadOrder?: string[];
  /** The peak memory of every start of the build, in MiB, in order. */
  peaks?: number[];
  /** The peak of the second start's memory, and the memory recorded for it, in MiB. */
  peakMiB: number;
  memoryMiB: number;
}

/** How much `--slim` removes: files the start did not touch, or every chunk it did not read. */
export type SlimMode = 'files' | 'chunks';
