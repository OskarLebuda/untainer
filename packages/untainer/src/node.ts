// The Node entry of `untainer`.
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { UntainerError } from "./core/errors.ts";
import { parseManifest } from "./core/manifest.ts";
import type { Image } from "./runtime/image.ts";
import type { LayerSource } from "./runtime/layer.ts";
import { createRuntimeWith, type Runtime, type RuntimeOptions } from "./runtime/runtime.ts";

export * from "./shared.ts";

const platform = {
  loopHelper: async () =>
    new Uint8Array(await readFile(new URL("../guest/unc-loop.aarch64", import.meta.url))),
};

/**
 * Boot a VM and return a runtime for containers in it.
 *
 * @example
 * import { createRuntime, unstable_loadImageDir } from "untainer";
 * const rt = await createRuntime({ images: [unstable_loadImageDir("./images/hello")] });
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  return createRuntimeWith(platform, options);
}

/**
 * Load an image from a local directory with `manifest.json` and one uncompressed layer per
 * `layers/<hex>.erofs`. Unstable: a stopgap until images are built and served as chunks.
 */
export async function unstable_loadImageDir(dir: string): Promise<Image> {
  let manifestText: string;
  try {
    manifestText = await readFile(join(dir, "manifest.json"), "utf8");
  } catch (error) {
    throw new UntainerError(
      "ERR_IMAGE_NOT_FOUND",
      `no image at ${dir}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const manifest = parseManifest(JSON.parse(manifestText));
  const layers = await Promise.all(
    manifest.layers.map((layer) =>
      fileLayer(join(dir, "layers", `${layer.digest.slice(7)}.erofs`)),
    ),
  );
  return { manifest, layers };
}

async function fileLayer(path: string): Promise<LayerSource> {
  const handle = await open(path, "r").catch((error: Error) => {
    throw new UntainerError("ERR_IMAGE_NOT_FOUND", `missing layer file ${path}: ${error.message}`, {
      cause: error,
    });
  });
  const { size } = await handle.stat();
  return {
    size,
    async read(offset, length) {
      const buffer = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      let done = 0;
      while (done < buffer.length) {
        const { bytesRead } = await handle.read(buffer, done, buffer.length - done, offset + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return buffer.subarray(0, done);
    },
    close: () => handle.close(),
  };
}
