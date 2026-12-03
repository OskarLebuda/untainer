// The browser entry of `untainer`.
import { createRuntimeWith, type Runtime, type RuntimeOptions } from "./runtime/runtime.ts";

export * from "./shared.ts";

const platform = {
  helper: async () =>
    new Uint8Array(
      await (await fetch(new URL("../guest/unc-helper.aarch64", import.meta.url))).arrayBuffer(),
    ),
};

/** Boot a VM and return a runtime for containers in it. */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  return createRuntimeWith(platform, options);
}
