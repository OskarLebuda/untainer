import type { Container } from '../runtime/container.ts';
import type { BuildResult } from './build.ts';
import type { ChunkStore } from './chunks.ts';
import type { ExitStatus } from './container.ts';
import type { ImageConfig, Manifest } from './manifest.ts';
import type { ImageResolver } from './resolver.ts';
import type { RunOptions } from './runtime.ts';
import type { TarEntryInput } from './tar.ts';

/** What a plugin can change of a build (`build()` of `untainer/build`, Node). */
export interface BuildHooks {
  /**
   * Files to add to the image, on top of its layers (a file of the image at the same path is
   * replaced). Called once per build, before the image's file system is made.
   *
   * @param context - The image being built: its name and the OCI config's `config`.
   * @returns The files.
   */
  files?(context: { name: string; tag?: string }): TarEntryInput[] | Promise<TarEntryInput[]>;
  /**
   * Change the image's config (command, environment, user, ports) before it is recorded.
   *
   * @param config - The config as untainer read it from the OCI image.
   * @returns The config to record; return it unchanged to keep it.
   */
  config?(config: ImageConfig): ImageConfig | Promise<ImageConfig>;
  /**
   * Called once the image is written.
   *
   * @param result - Where it is, its manifest, sizes and timings.
   * @returns Nothing.
   */
  done?(result: BuildResult): void | Promise<void>;
}

/** What a plugin can change of a runtime. */
export interface RuntimeHooks {
  /**
   * Called before a container is created: return options to use instead (more environment, other
   * volumes...).
   *
   * @param image - The image's manifest.
   * @param options - The options `rt.run()` was given, after earlier plugins.
   * @returns The options to use, or nothing to keep them.
   */
  run?(image: Manifest, options: RunOptions): RunOptions | void;
  /**
   * Called once a container has exited (not when its VM stopped answering).
   *
   * @param container - The container.
   * @param status - How it ended.
   * @returns Nothing.
   */
  exit?(container: Container, status: ExitStatus): void;
}

/**
 * A plugin: a name and any of these. `createRuntime({ plugins })` and `build(ref, { plugins })`
 * take a list; plugins apply in their order.
 */
export interface UntainerPlugin {
  /** A name for messages, such as `my-store`. */
  name: string;
  /** Resolvers for references, tried after the runtime's `resolvers` and before the built-in ones. */
  resolvers?: ImageResolver[];
  /** The store for images loaded by reference, unless the runtime is given one (the last plugin's wins). */
  store?: ChunkStore;
  /** Build hooks. */
  build?: BuildHooks;
  /** Runtime hooks. */
  runtime?: RuntimeHooks;
}
