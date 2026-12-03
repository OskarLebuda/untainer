import { UntainerError } from './errors.ts';

/** The manifest schema versions this package understands. */
export const MANIFEST_SCHEMA = 1;

/** Where an image came from, for reports and cache keys. */
export interface ImageSourceInfo {
  /** For example `oci`, `oci-archive`, `dir`. */
  type: string;
  /** The reference the image was built from, such as `docker.io/library/postgres:17-alpine`. */
  ref: string;
  /** Digest of the source image, if known. */
  digest?: string;
}

/** Role of a layer in the stack, from the bottom up. */
export type LayerRole = 'base' | 'runtime' | 'app';

/** One read-only layer of an image. */
export interface LayerRef {
  /** `sha256:<hex>` of the layer's file system image. */
  digest: string;
  role: LayerRole;
  /** Size of the layer's file system image in bytes. */
  size: number;
  /** Base URL the layer is served from. Absent: next to the manifest. */
  url?: string;
}

/** How to run the image, taken from the OCI image config. */
export interface ImageConfig {
  entrypoint: string[];
  cmd: string[];
  env: Record<string, string>;
  workdir: string;
  /** `uid:gid`, `uid`, or a user name from the image's `/etc/passwd`. */
  user: string;
  ports: number[];
  volumes: string[];
}

/** What the build measured about the image. */
export interface ImageProfile {
  /** Readiness probe, for example `tcp:5432` (see `parseProbe`). */
  probe?: string;
  /** Bytes read until the probe passed. */
  bootBytes?: number;
  /** Guest memory the image needs, in MiB. */
  memoryMiB?: number;
}

/** A micro-image manifest (`manifest.json`). */
export interface Manifest {
  schema: typeof MANIFEST_SCHEMA;
  name: string;
  tag?: string;
  arch: 'aarch64';
  source?: ImageSourceInfo;
  /** Bottom to top: the first layer is the lowest. */
  layers: LayerRef[];
  config: ImageConfig;
  profile?: ImageProfile;
  /** Free-form data for plugins, keys prefixed with the plugin name. */
  annotations: Record<string, unknown>;
}

/** At most this many layers per image. */
export const MAX_LAYERS = 3;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ROLES: readonly LayerRole[] = ['base', 'runtime', 'app'];

/**
 * Validate a parsed `manifest.json` and fill in defaults.
 * Unknown fields are ignored, so newer optional fields do not break older readers.
 *
 * @throws {UntainerError} `ERR_SCHEMA` for an unknown schema, `ERR_MANIFEST` for anything else.
 * @example
 * const manifest = parseManifest(await (await fetch(url)).json());
 */
export function parseManifest(input: unknown): Manifest {
  const m = object(input, 'manifest');
  if (m.schema !== MANIFEST_SCHEMA) {
    throw new UntainerError(
      'ERR_SCHEMA',
      `unsupported manifest schema ${JSON.stringify(m.schema)}: this version of untainer reads schema ${MANIFEST_SCHEMA}`,
    );
  }
  const arch = m.arch ?? 'aarch64';
  if (arch !== 'aarch64') invalid('arch', `must be "aarch64", got ${JSON.stringify(arch)}`);
  const layers = array(m.layers, 'layers').map((value, i) => parseLayer(value, `layers[${i}]`));
  if (layers.length === 0 || layers.length > MAX_LAYERS) {
    invalid('layers', `must have 1 to ${MAX_LAYERS} layers, got ${layers.length}`);
  }
  const manifest: Manifest = {
    schema: MANIFEST_SCHEMA,
    name: nonEmptyString(m.name, 'name'),
    arch,
    layers,
    config: parseConfig(m.config ?? {}),
    annotations: m.annotations === undefined ? {} : object(m.annotations, 'annotations'),
  };
  if (m.tag !== undefined) manifest.tag = nonEmptyString(m.tag, 'tag');
  if (m.source !== undefined) manifest.source = parseSource(m.source);
  if (m.profile !== undefined) manifest.profile = parseProfile(m.profile);
  return manifest;
}

function parseLayer(value: unknown, path: string): LayerRef {
  const l = object(value, path);
  const digest = nonEmptyString(l.digest, `${path}.digest`);
  if (!DIGEST.test(digest)) invalid(`${path}.digest`, `must be sha256:<64 hex digits>`);
  const role = l.role;
  if (!ROLES.includes(role as LayerRole))
    invalid(`${path}.role`, `must be one of ${ROLES.join(', ')}`);
  const layer: LayerRef = {
    digest,
    role: role as LayerRole,
    size: positiveInteger(l.size, `${path}.size`),
  };
  if (l.url !== undefined) layer.url = nonEmptyString(l.url, `${path}.url`);
  return layer;
}

function parseConfig(value: unknown): ImageConfig {
  const c = object(value, 'config');
  return {
    entrypoint: c.entrypoint === undefined ? [] : strings(c.entrypoint, 'config.entrypoint'),
    cmd: c.cmd === undefined ? [] : strings(c.cmd, 'config.cmd'),
    env: c.env === undefined ? {} : stringRecord(c.env, 'config.env'),
    workdir: c.workdir === undefined ? '/' : absolutePath(c.workdir, 'config.workdir'),
    user: c.user === undefined ? '0:0' : nonEmptyString(c.user, 'config.user'),
    ports:
      c.ports === undefined
        ? []
        : array(c.ports, 'config.ports').map((p, i) => port(p, `config.ports[${i}]`)),
    volumes:
      c.volumes === undefined
        ? []
        : array(c.volumes, 'config.volumes').map((v, i) => absolutePath(v, `config.volumes[${i}]`)),
  };
}

function parseSource(value: unknown): ImageSourceInfo {
  const s = object(value, 'source');
  const source: ImageSourceInfo = {
    type: nonEmptyString(s.type, 'source.type'),
    ref: nonEmptyString(s.ref, 'source.ref'),
  };
  if (s.digest !== undefined) source.digest = nonEmptyString(s.digest, 'source.digest');
  return source;
}

function parseProfile(value: unknown): ImageProfile {
  const p = object(value, 'profile');
  const profile: ImageProfile = {};
  if (p.probe !== undefined) profile.probe = nonEmptyString(p.probe, 'profile.probe');
  if (p.bootBytes !== undefined)
    profile.bootBytes = nonNegativeInteger(p.bootBytes, 'profile.bootBytes');
  if (p.memoryMiB !== undefined)
    profile.memoryMiB = positiveInteger(p.memoryMiB, 'profile.memoryMiB');
  return profile;
}

function invalid(path: string, problem: string): never {
  throw new UntainerError('ERR_MANIFEST', `invalid manifest: ${path} ${problem}`);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    invalid(path, 'must be an object');
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) invalid(path, 'must be an array');
  return value;
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '') invalid(path, 'must be a non-empty string');
  return value;
}

function strings(value: unknown, path: string): string[] {
  return array(value, path).map((v, i) => {
    if (typeof v !== 'string') invalid(`${path}[${i}]`, 'must be a string');
    return v;
  });
}

function stringRecord(value: unknown, path: string): Record<string, string> {
  const record = object(value, path);
  for (const [key, v] of Object.entries(record))
    if (typeof v !== 'string') invalid(`${path}.${key}`, 'must be a string');
  return record as Record<string, string>;
}

function absolutePath(value: unknown, path: string): string {
  const s = nonEmptyString(value, path);
  if (!s.startsWith('/')) invalid(path, 'must be an absolute path');
  return s;
}

function nonNegativeInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    invalid(path, 'must be a non-negative integer');
  return value as number;
}

function positiveInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    invalid(path, 'must be a positive integer');
  return value as number;
}

function port(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65535) {
    invalid(path, 'must be a port number from 1 to 65535');
  }
  return value as number;
}
