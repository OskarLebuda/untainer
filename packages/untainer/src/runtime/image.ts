import type { Manifest } from '../types/manifest.ts';

/**
 * The name `rt.run()` finds an image under.
 *
 * @param manifest - The image's manifest.
 * @returns `name:tag`, or just `name` when the manifest has no tag.
 */
export function imageName(manifest: Manifest): string {
  return manifest.tag ? `${manifest.name}:${manifest.tag}` : manifest.name;
}
