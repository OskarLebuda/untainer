// The browser entry of `untainer`.
import type { Runtime } from './runtime/runtime.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { Platform, RuntimeOptions } from './types/runtime.ts';

export * from './shared.ts';

const platform: Platform = { helper };

/**
 * Boot a VM and return a runtime for containers in it.
 *
 * @param options - Images to know up front, memory, network, logging.
 * @returns The runtime.
 * @throws {UntainerError} `ERR_VM` when the VM cannot boot, `ERR_MANIFEST` for an image whose
 *   layer sources do not match its manifest.
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  return createRuntimeWith(platform, options);
}

/**
 * Fetch the guest helper binary, which ships next to the package's `dist/` directory.
 *
 * @returns The bytes of `guest/unc-helper.aarch64`.
 * @throws {TypeError} When the request fails, as `fetch()` does.
 */
async function helper(): Promise<Uint8Array> {
  const res = await fetch(new URL('../guest/unc-helper.aarch64', import.meta.url));
  return new Uint8Array(await res.arrayBuffer());
}
