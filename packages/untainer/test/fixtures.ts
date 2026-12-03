import { makeImage } from "../../../scripts/make-image.ts";
import { unstable_loadImageDir } from "../src/node.ts";
import type { Image } from "../src/shared.ts";

/** The busybox httpd test image, built once and cached in ~/.cache/untainer/images/hello. */
export async function helloImage(): Promise<Image> {
  const { dir } = await makeImage("hello");
  return unstable_loadImageDir(dir);
}
