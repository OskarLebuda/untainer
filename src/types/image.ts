import type { LayerSource } from './layer.ts';
import type { Manifest } from './manifest.ts';

/** An image the runtime can run: its manifest and a source for each of its layers. */
export interface Image {
  readonly manifest: Manifest;
  /** One per `manifest.layers` entry, in the same order (bottom first). */
  readonly layers: readonly LayerSource[];
  /**
   * The files with content in chunks `--slim` removed from a layer (`layers[].removedFiles`).
   *
   * @param layer - Which layer, by index.
   * @param chunks - Removed chunks, by index.
   * @returns Absolute paths, sorted; empty when the image does not say.
   */
  removedFiles?(layer: number, chunks: readonly number[]): Promise<string[]>;
  /**
   * The image's snapshot (`manifest.snapshot`): its file fetched, decompressed and checked
   * against its SHA-256.
   *
   * @returns unkernel's encoded snapshot.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when it does not decompress or does not match.
   */
  snapshot?(): Promise<Uint8Array>;
}
