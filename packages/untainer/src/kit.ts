// untainer/kit: what a plugin needs, and nothing that runs a VM. Works in Node and in a browser.
import type { UntainerPlugin } from './types/plugin.ts';

export { UntainerError, isUntainerError } from './core/errors.ts';
export { memoryStore } from './runtime/stores.ts';
export type { BuildResult } from './types/build.ts';
export type { ChunkSource, ChunkStore } from './types/chunks.ts';
export type { ExitStatus } from './types/container.ts';
export type { ImageConfig, Manifest } from './types/manifest.ts';
export type { BuildHooks, RuntimeHooks, UntainerPlugin } from './types/plugin.ts';
export type { ImageResolver, ResolveContext, ResolvedReference } from './types/resolver.ts';
export type { RunOptions } from './types/runtime.ts';
export type { TarEntryInput } from './types/tar.ts';

/**
 * Declare a plugin. It returns the plugin as it is: it exists for its type, so that an editor
 * checks the hooks and their arguments.
 *
 * @param plugin - The plugin.
 * @returns The same plugin.
 * @example
 * import { definePlugin } from 'untainer/kit';
 * export default definePlugin({
 *   name: 'stamp',
 *   build: { files: () => [{ name: 'etc/stamp', mode: 0o644, data: new TextEncoder().encode('built\n') }] },
 * });
 */
export function definePlugin(plugin: UntainerPlugin): UntainerPlugin {
  return plugin;
}
