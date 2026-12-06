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
  /** Free-form data for plugins, keys prefixed with the plugin name. */
  annotations: Record<string, unknown>;
}
