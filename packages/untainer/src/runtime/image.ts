import type { Manifest } from '../core/manifest.ts';
import type { LayerSource } from './layer.ts';

/** An image the runtime can run: its manifest and a source for each of its layers. */
export interface Image {
  readonly manifest: Manifest;
  /** One per `manifest.layers` entry, in the same order (bottom first). */
  readonly layers: readonly LayerSource[];
}

/** `name` or `name:tag`: how `rt.run()` finds an image by name. */
export function imageName(manifest: Manifest): string {
  return manifest.tag ? `${manifest.name}:${manifest.tag}` : manifest.name;
}
