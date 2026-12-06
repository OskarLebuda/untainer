/** Where an image came from, for reports and cache keys. */
export interface ImageSourceInfo {
  /** For example `oci`, `oci-archive`, `dir`. */
  type: string;
  /** The reference the image was built from, such as `docker.io/library/postgres:17-alpine`. */
  ref: string;
  /** Digest of the source image, if known. */
  digest?: string;
  /**
   * The source image's layers, bottom first, by the digest of their uncompressed tars (OCI
   * `diff_ids`). An image whose layers start with these can be built over this one as its base.
   */
  layers?: string[];
}

/** Role of a layer in the stack, from the bottom up. */
export type LayerRole = 'base' | 'runtime' | 'app';

/** One read-only layer of an image. */
export interface LayerRef {
  /** `sha256:<hex>` of the layer's file system image. */
  digest: string;
  role: LayerRole;
  /** Size of the layer's file system image in bytes. */
  size: number;
  /** Base URL the layer is served from. Absent: next to the manifest. */
  url?: string;
  /** The chunks a start reads, in the order it first reads them, packed into parts. */
  boot?: BootBundleRef;
  /**
   * Chunks the image's start reads of this layer, by index in the layer index: fetched when the
   * image loads, a few at a time, each unless the store has it. For a base too large to bundle
   * whole, whose chunks images over it share through the store.
   */
  prefetch?: number[];
  /**
   * Chunks `--slim` removed, by index in the layer index: the image has no file for them, and
   * reading one is `ERR_SLIM`.
   */
  removed?: number[];
  /**
   * SHA-256 (hex) of `slim/<hash>.json`: for each removed chunk, the files with content in it.
   * Read only to name what a container could not read.
   */
  removedFiles?: string;
}

/** A layer's boot bundle: the chunks its start reads, in read order, in parts of at most `partSize`. */
export interface BootBundleRef {
  /** The largest a part may be, in bytes (a host's file size limit, such as jsDelivr's 20 MB). */
  partSize: number;
  /** In read order: each is `boot/<hash>.bin`, named after the SHA-256 of its bytes. */
  parts: Array<{ hash: string; size: number }>;
}

/** How to run the image, taken from the OCI image config. */
export interface ImageConfig {
  entrypoint: string[];
  cmd: string[];
  env: Record<string, string>;
  workdir: string;
  /** `uid:gid`, `uid`, `user:group` or a user name from the image's `/etc/passwd`. */
  user: string;
  ports: number[];
  volumes: string[];
}

/** What the build measured about the image. */
export interface ImageProfile {
  /** Readiness probe, for example `tcp:5432` (see `parseProbe`). */
  probe?: string;
  /** Bytes read until the probe passed. */
  bootBytes?: number;
  /** Guest memory the image needs, in MiB. */
  memoryMiB?: number;
}

/** A micro-image manifest (`manifest.json`). */
export interface Manifest {
  schema: 1;
  name: string;
  tag?: string;
  arch: 'aarch64';
  source?: ImageSourceInfo;
  /** Bottom to top: the first layer is the lowest. */
  layers: LayerRef[];
  config: ImageConfig;
  profile?: ImageProfile;
  /** A VM saved with the image's container running and ready (`untainer build --snapshot`). */
  snapshot?: SnapshotInfo;
  /** Free-form data for plugins, keys prefixed with the plugin name. */
  annotations: Record<string, unknown>;
}

/**
 * A VM saved with the image's container started and ready, for a warm start
 * (`createRuntime({ warmStart: true })`): the guest's whole memory, the container's processes,
 * its environment and anything it made before it was ready included.
 */
export interface SnapshotInfo {
  /** The file in the image's directory: unkernel's encoded snapshot, compressed with zstd. */
  file: string;
  /** The file's size in bytes. */
  bytes: number;
  /** The encoded snapshot's size in bytes, uncompressed. */
  size: number;
  /** The encoded snapshot's SHA-256, uncompressed, in hex. */
  sha256: string;
  /** unkernel's kernel build it was made with: a restore needs the same one. */
  fingerprint: string;
  /** Whether the kernel ran with 64-bit memory: a restore needs the same. */
  memory64: boolean;
  /** The VM's memory, in MiB. */
  memoryMiB: number;
  /** SHA-256 (hex) of the guest's files it was made with (`unc` and `unc-helper`). */
  guest: string;
  /** Where each layer is mounted in the guest, by layer index. */
  mounts: string[];
  /** The container that runs in it, as the runtime started it. */
  container: SnapshotContainer;
  /**
   * The chunks a resume reads, by layer index, each a sorted list of chunk indexes: recorded by
   * the build, which resumed the snapshot once, through its probe and a moment after. A warm
   * start with `'auto'` fetches them with the snapshot. Optional.
   */
  chunks?: number[][];
}

/**
 * The container a snapshot holds, as `rt.run()` started it. Its environment is not here: it is
 * in the snapshot (the guest's `/run/unc/c/ID/env.json`), read back at a resume.
 */
export interface SnapshotContainer {
  id: string;
  name: string;
  argv: string[];
  workdir: string;
  user: string;
  init: boolean;
  /** Its probe, in the `--probe` syntax, if it has one. */
  probe?: string;
  /** Its first port, if it has one. */
  port?: number;
  /** The ports it holds in the VM's network. */
  ports: number[];
  oomTag: number;
}
