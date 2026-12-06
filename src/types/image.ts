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
   * The image's snapshot (`manifest.snapshot`): its file read from the store when it has a copy,
   * else fetched (and put into the store), decompressed and checked against its SHA-256. A
   * damaged copy in the store is fetched again.
   *
   * @param options - `fetch: false`: only a copy at hand (in a directory or the store), never
   *   the network.
   * @returns unkernel's encoded snapshot.
   * @throws {UntainerError} `ERR_CHUNK_HASH` when it does not decompress or does not match,
   *   `ERR_IMAGE_NOT_FOUND` with `fetch: false` when the store has no copy.
   */
  snapshot?(options?: { fetch?: boolean }): Promise<Uint8Array>;
  /**
   * Whether `snapshot()` reads the file without the network: an image in a directory, or one
   * whose store has the file. Without the method, it does not.
   *
   * @returns True when the file is at hand.
   */
  snapshotStored?(): Promise<boolean>;
  /**
   * Fetch the snapshot's file into the store, as it came, for a later start, then the chunks a
   * resume reads (`snapshot.chunks`) that the store does not have; each is checked when a start
   * reads it. Does nothing without a store or when the store has them all.
   *
   * @param signal - Aborts the fetches; a file or chunk not fetched whole is not stored.
   * @returns True when it fetched and stored anything.
   * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the file cannot be fetched, and what the
   *   store's `put()` throws.
   */
  fetchSnapshot?(signal?: AbortSignal): Promise<boolean>;
}
