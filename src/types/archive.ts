import type { Descriptor, OciImageConfig } from './registry.ts';

/** An image found in an OCI layout archive, resolved for linux/arm64. */
export interface ArchiveImage {
  /** The archive file. */
  path: string;
  /**
   * The image's name as the archive records it (`docker.io/library/app:v1`), or undefined when
   * it records none.
   */
  ref?: string;
  /** Digest of the linux/arm64 image manifest. */
  manifestDigest: string;
  config: OciImageConfig;
  /** Layer blobs, bottom first. */
  layers: Descriptor[];
  /** Where each blob's bytes are in the archive file, by digest. */
  blobs: Map<string, { offset: number; size: number }>;
}
