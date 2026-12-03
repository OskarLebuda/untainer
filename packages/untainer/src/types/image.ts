import type { LayerSource } from './layer.ts';
import type { Manifest } from './manifest.ts';

/** An image the runtime can run: its manifest and a source for each of its layers. */
export interface Image {
  readonly manifest: Manifest;
  /** One per `manifest.layers` entry, in the same order (bottom first). */
  readonly layers: readonly LayerSource[];
}
