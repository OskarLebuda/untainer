// Exports shared by the Node and browser entries.
export { UntainerError, isUntainerError } from './core/errors.ts';
export { MANIFEST_SCHEMA, MAX_LAYERS, parseManifest } from './core/manifest.ts';
export { parseProbe } from './core/probe.ts';
export { chunkedLayer } from './runtime/chunked.ts';
export { createChunkCache, defaultChunkCache } from './runtime/chunk-cache.ts';
export { httpSource } from './runtime/http.ts';
export { memoryStore } from './runtime/stores.ts';
export {
  BUILTIN_RESOLVERS,
  githubPagesResolver,
  githubResolver,
  jsdelivrResolver,
  npmResolver,
  resolveReference,
} from './runtime/resolvers.ts';
export { memoryLayer } from './runtime/layer.ts';
export { diskVolume, memoryVolume, tmpfsVolume } from './runtime/volumes.ts';
// browsers only: on Node it refuses (no service workers), publishPort() is the way there
export { publishUrl } from './web/url.ts';
export { wispBackend } from './runtime/wisp.ts';
export type { Container } from './runtime/container.ts';
export type { Runtime } from './runtime/runtime.ts';
export type {
  ContainerState,
  ExecOptions,
  ExecResult,
  GuestCallOptions,
  ExitStatus,
  PublishedPort,
  PublishOptions,
  Process,
} from './types/container.ts';
export type { UntainerErrorCode } from './types/errors.ts';
export type { PublishedUrl, PublishUrlOptions } from './types/url.ts';
export type {
  BrowserStore,
  ChunkCache,
  ChunkCacheOptions,
  ChunkCacheStats,
  ChunkDecoder,
  ChunkHandle,
  ChunkSource,
  ChunkStore,
  ChunkedLayerOptions,
  DecodedChunk,
  LoadImageOptions,
} from './types/chunks.ts';
export type { Image } from './types/image.ts';
export type { LayerSource } from './types/layer.ts';
export type { LogStream } from './types/logs.ts';
export type {
  ImageConfig,
  ImageProfile,
  ImageSourceInfo,
  LayerRef,
  LayerRole,
  Manifest,
} from './types/manifest.ts';
export type { LayerIndex } from './types/pack.ts';
export type { ImageResolver, ResolveContext, ResolvedReference } from './types/resolver.ts';
export type { Probe } from './types/probe.ts';
export type { RunOptions, RuntimeOptions, ServiceOptions } from './types/runtime.ts';
export type { BuildHooks, RuntimeHooks, UntainerPlugin } from './types/plugin.ts';
export type { Volume } from './types/volume.ts';
export type {
  BlockedClass,
  BlockedConnection,
  DirectNet,
  NetPolicyOptions,
  PolicyNet,
  WispNet,
} from './types/net.ts';
export type { NetBackend, VmKernel } from './types/vm.ts';
