/** An image reference split into its parts. */
export interface ImageReference {
  /** Registry host, `docker.io` for Docker Hub. */
  registry: string;
  /** Repository path, with `library/` for official Docker Hub images. */
  repository: string;
  /** Tag; `latest` when neither a tag nor a digest was given. */
  tag?: string;
  /** `sha256:...` when the reference pins a digest. */
  digest?: string;
}

/** A content descriptor from an OCI index or manifest. */
export interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  platform?: { os: string; architecture: string; variant?: string };
}

/** The parts of an OCI image config the build uses. */
export interface OciImageConfig {
  config?: {
    Entrypoint?: string[] | null;
    Cmd?: string[] | null;
    Env?: string[] | null;
    WorkingDir?: string;
    User?: string;
    ExposedPorts?: Record<string, unknown> | null;
    Volumes?: Record<string, unknown> | null;
    Labels?: Record<string, string> | null;
  };
  rootfs: { type: string; diff_ids: string[] };
}

/** An image resolved for linux/arm64. */
export interface ResolvedImage {
  reference: ImageReference;
  /** Digest of what the tag points at: an index, or a manifest for single-platform images. */
  digest: string;
  /** Digest of the linux/arm64 image manifest. */
  manifestDigest: string;
  config: OciImageConfig;
  configDigest: string;
  /** Compressed layer blobs, bottom first. */
  layers: Descriptor[];
}

/** Options of the registry client. */
export interface RegistryOptions {
  /** Directory for the blob cache; blobs live in `blobs/sha256/<hex>`. */
  cacheDir: string;
  /** Docker Hub's API endpoint. Default `https://registry-1.docker.io`; tests point it elsewhere. */
  dockerHubUrl?: string;
  /** Docker Hub pull-through mirrors (base URLs), tried when Docker Hub answers 429. */
  mirrors?: string[];
  /** Credentials for token requests: Docker Hub raises the pull limit for authenticated users. */
  credentials?: { username: string; password: string };
  /** Blobs at least this large are fetched as parallel ranges. Default 16 MiB. */
  rangeThreshold?: number;
  /** Number of parallel ranges for a large blob. Default 4. */
  rangeParts?: number;
  /** Replaces the global fetch, for tests. */
  fetch?: typeof fetch;
  /** Called as blob bytes arrive from the network, with the blob's digest and the byte count. */
  onBytes?: (digest: string, bytes: number) => void;
}
