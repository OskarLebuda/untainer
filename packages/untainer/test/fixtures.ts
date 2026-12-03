import { makeImage } from '../../../scripts/make-image.ts';
import { unstable_loadImageDir } from '../src/node.ts';
import type { Image } from '../src/shared.ts';

/**
 * The BusyBox httpd test image. Built on first use (in a VM, with network access) and cached in
 * ~/.cache/untainer/images under a hash of its recipe.
 *
 * @returns The image, loaded from its directory.
 * @throws {Error} When the image cannot be built.
 */
export async function helloImage(): Promise<Image> {
  const { dir } = await makeImage('hello');
  return unstable_loadImageDir(dir);
}
