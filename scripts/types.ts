/** What `makeImage()` produced. */
export interface MadeImage {
  dir: string;
  name: string;
  /** Milliseconds per build step; empty when the image was already built. */
  timings: Record<string, number>;
}

/** The fields of an OCI image config that untainer uses. */
export interface OciConfig {
  Entrypoint?: string[] | null;
  Cmd?: string[] | null;
  Env?: string[] | null;
  WorkingDir?: string;
  User?: string;
  ExposedPorts?: Record<string, unknown> | null;
  Volumes?: Record<string, unknown> | null;
}

/** A descriptor in an OCI index or manifest. */
export interface OciDescriptor {
  digest: string;
  platform?: { os: string; architecture: string; variant?: string };
}
