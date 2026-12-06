import type {
  BootBundleRef,
  ImageConfig,
  ImageProfile,
  ImageSourceInfo,
  LayerRef,
  LayerRole,
  Manifest,
  SnapshotContainer,
  SnapshotInfo,
} from '../types/manifest.ts';
import { UntainerError } from './errors.ts';

/** The manifest schema version this package reads and writes. */
export const MANIFEST_SCHEMA = 1;

/** At most this many layers per image. */
export const MAX_LAYERS = 3;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ROLES: readonly LayerRole[] = ['base', 'runtime', 'app'];

/**
 * Validate a parsed `manifest.json` and fill in the defaults of optional fields.
 * Unknown fields are ignored, so that newer optional fields do not break older readers.
 *
 * @param input - The result of `JSON.parse()` on a manifest.
 * @returns The manifest with every default filled in.
 * @throws {UntainerError} `ERR_SCHEMA` when `schema` is not 1, `ERR_MANIFEST` for any other
 *   invalid field (the message names the field, such as `config.ports[1]`).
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
  if (m.snapshot !== undefined) manifest.snapshot = parseSnapshot(m.snapshot, layers.length);
  return manifest;
}

/**
 * Validate one entry of `layers`.
 *
 * @param value - The entry.
 * @param path - Its place in the manifest, such as `layers[0]`, for error messages.
 * @returns The layer.
 * @throws {UntainerError} `ERR_MANIFEST` for a bad digest, role, size or URL.
 */
function parseLayer(value: unknown, path: string): LayerRef {
  const l = object(value, path);
  const digest = nonEmptyString(l.digest, `${path}.digest`);
  if (!DIGEST.test(digest)) invalid(`${path}.digest`, `must be sha256:<64 hex digits>`);
  const role = l.role;
  if (!ROLES.includes(role as LayerRole)) {
    invalid(`${path}.role`, `must be one of ${ROLES.join(', ')}`);
  }
  const layer: LayerRef = {
    digest,
    role: role as LayerRole,
    size: positiveInteger(l.size, `${path}.size`),
  };
  if (l.url !== undefined) layer.url = nonEmptyString(l.url, `${path}.url`);
  if (l.removedFiles !== undefined) {
    if (typeof l.removedFiles !== 'string' || !/^[0-9a-f]{64}$/.test(l.removedFiles)) {
      invalid(`${path}.removedFiles`, 'must be a SHA-256 in hex');
    }
    layer.removedFiles = l.removedFiles as string;
  }
  if (l.removed !== undefined) layer.removed = chunkIndexes(l.removed, `${path}.removed`);
  if (l.prefetch !== undefined) layer.prefetch = chunkIndexes(l.prefetch, `${path}.prefetch`);
  if (l.boot !== undefined) layer.boot = parseBoot(l.boot, `${path}.boot`);
  return layer;
}

/**
 * Validate a layer's `boot`.
 *
 * @param value - The `boot` object.
 * @param path - Its path, for error messages.
 * @returns The boot bundle's description.
 * @throws {UntainerError} `ERR_MANIFEST` when it is not one.
 */
function parseBoot(value: unknown, path: string): BootBundleRef {
  const b = object(value, path);
  const partSize = positiveInteger(b.partSize, `${path}.partSize`);
  const parts = array(b.parts, `${path}.parts`).map((part, i) => {
    const p = object(part, `${path}.parts[${i}]`);
    const hash = nonEmptyString(p.hash, `${path}.parts[${i}].hash`);
    if (!/^[0-9a-f]{64}$/.test(hash)) invalid(`${path}.parts[${i}].hash`, 'must be 64 hex digits');
    return { hash, size: positiveInteger(p.size, `${path}.parts[${i}].size`) };
  });
  return { partSize, parts };
}

/**
 * Validate `config` and fill in Docker's defaults: root user, `/` as working directory, no
 * command, ports or volumes.
 *
 * @param value - The `config` object, or `{}` when the manifest has none.
 * @returns The configuration with every field present.
 * @throws {UntainerError} `ERR_MANIFEST` for a field of the wrong type or a relative path.
 */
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

/**
 * Validate `source`.
 *
 * @param value - The `source` object.
 * @returns The source description.
 * @throws {UntainerError} `ERR_MANIFEST` when `type` or `ref` is missing.
 */
function parseSource(value: unknown): ImageSourceInfo {
  const s = object(value, 'source');
  const source: ImageSourceInfo = {
    type: nonEmptyString(s.type, 'source.type'),
    ref: nonEmptyString(s.ref, 'source.ref'),
  };
  if (s.digest !== undefined) source.digest = nonEmptyString(s.digest, 'source.digest');
  if (s.layers !== undefined) {
    source.layers = array(s.layers, 'source.layers').map((d, i) =>
      nonEmptyString(d, `source.layers[${i}]`),
    );
  }
  return source;
}

/**
 * Validate `profile`. The probe is kept as text; it is parsed when a container uses it.
 *
 * @param value - The `profile` object.
 * @returns The profile with only the fields the manifest has.
 * @throws {UntainerError} `ERR_MANIFEST` for a field of the wrong type.
 */
function parseProfile(value: unknown): ImageProfile {
  const p = object(value, 'profile');
  const profile: ImageProfile = {};
  if (p.probe !== undefined) profile.probe = nonEmptyString(p.probe, 'profile.probe');
  if (p.bootBytes !== undefined) {
    profile.bootBytes = nonNegativeInteger(p.bootBytes, 'profile.bootBytes');
  }
  if (p.memoryMiB !== undefined) {
    profile.memoryMiB = positiveInteger(p.memoryMiB, 'profile.memoryMiB');
  }
  return profile;
}

/**
 * Validate `snapshot`.
 *
 * @param value - The `snapshot` object.
 * @param layers - How many layers the image has: one mount path each.
 * @returns The snapshot's description.
 * @throws {UntainerError} `ERR_MANIFEST` when it is not one.
 */
function parseSnapshot(value: unknown, layers: number): SnapshotInfo {
  const s = object(value, 'snapshot');
  const file = nonEmptyString(s.file, 'snapshot.file');
  if (!/^[\w.-]+$/.test(file) || file.startsWith('.')) {
    invalid('snapshot.file', 'must be a file name in the image directory');
  }
  const sha256 = nonEmptyString(s.sha256, 'snapshot.sha256');
  if (!/^[0-9a-f]{64}$/.test(sha256)) invalid('snapshot.sha256', 'must be a SHA-256 in hex');
  const guest = nonEmptyString(s.guest, 'snapshot.guest');
  if (!/^[0-9a-f]{64}$/.test(guest)) invalid('snapshot.guest', 'must be a SHA-256 in hex');
  if (typeof s.memory64 !== 'boolean') invalid('snapshot.memory64', 'must be true or false');
  const mounts = strings(s.mounts, 'snapshot.mounts');
  if (mounts.length !== layers || mounts.some((m) => !m.startsWith('/run/unc/img/'))) {
    invalid('snapshot.mounts', `must be one /run/unc/img/ path per layer (${layers})`);
  }
  const c = object(s.container, 'snapshot.container');
  const container: SnapshotContainer = {
    id: nonEmptyString(c.id, 'snapshot.container.id'),
    name: nonEmptyString(c.name, 'snapshot.container.name'),
    argv: strings(c.argv, 'snapshot.container.argv'),
    workdir: absolutePath(c.workdir, 'snapshot.container.workdir'),
    user: nonEmptyString(c.user, 'snapshot.container.user'),
    init: c.init === true,
    ports: array(c.ports ?? [], 'snapshot.container.ports').map((p, i) =>
      port(p, `snapshot.container.ports[${i}]`),
    ),
    oomTag: positiveInteger(c.oomTag, 'snapshot.container.oomTag'),
  };
  if (c.probe !== undefined) container.probe = nonEmptyString(c.probe, 'snapshot.container.probe');
  if (c.port !== undefined) container.port = port(c.port, 'snapshot.container.port');
  const chunks =
    s.chunks === undefined
      ? undefined
      : array(s.chunks, 'snapshot.chunks').map((list, i) =>
          chunkIndexes(list, `snapshot.chunks[${i}]`),
        );
  if (chunks && chunks.length !== layers) {
    invalid('snapshot.chunks', `must be one list per layer (${layers})`);
  }
  return {
    file,
    bytes: positiveInteger(s.bytes, 'snapshot.bytes'),
    size: positiveInteger(s.size, 'snapshot.size'),
    sha256,
    fingerprint: nonEmptyString(s.fingerprint, 'snapshot.fingerprint'),
    memory64: s.memory64 as boolean,
    memoryMiB: positiveInteger(s.memoryMiB, 'snapshot.memoryMiB'),
    guest,
    mounts,
    container,
    ...(chunks ? { chunks } : {}),
  };
}

/**
 * Throw the error for an invalid field.
 *
 * @param path - The field, such as `config.ports[1]`.
 * @param problem - What is wrong with it.
 * @returns Never; it always throws.
 * @throws {UntainerError} `ERR_MANIFEST`, always.
 */
function invalid(path: string, problem: string): never {
  throw new UntainerError('ERR_MANIFEST', `invalid manifest: ${path} ${problem}`);
}

/**
 * Require a plain object (not an array, not null).
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The value as a record.
 * @throws {UntainerError} `ERR_MANIFEST` for anything else.
 */
function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(path, 'must be an object');
  }
  return value as Record<string, unknown>;
}

/**
 * Require a list of chunk indexes.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The indexes.
 * @throws {UntainerError} `ERR_MANIFEST` for anything but non-negative integers.
 */
function chunkIndexes(value: unknown, path: string): number[] {
  return array(value, path).map((n, i) => {
    if (!Number.isInteger(n) || (n as number) < 0)
      invalid(`${path}[${i}]`, 'must be a chunk index');
    return n as number;
  });
}

/**
 * Require an array.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The array.
 * @throws {UntainerError} `ERR_MANIFEST` for anything else.
 */
function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) invalid(path, 'must be an array');
  return value;
}

/**
 * Require a string with at least one character.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The string.
 * @throws {UntainerError} `ERR_MANIFEST` for an empty string or another type.
 */
function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '') invalid(path, 'must be a non-empty string');
  return value;
}

/**
 * Require an array of strings.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The strings.
 * @throws {UntainerError} `ERR_MANIFEST` naming the first element that is not a string.
 */
function strings(value: unknown, path: string): string[] {
  return array(value, path).map((v, i) => {
    if (typeof v !== 'string') invalid(`${path}[${i}]`, 'must be a string');
    return v;
  });
}

/**
 * Require an object whose values are all strings, such as `env`.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The record.
 * @throws {UntainerError} `ERR_MANIFEST` naming the first key whose value is not a string.
 */
function stringRecord(value: unknown, path: string): Record<string, string> {
  const record = object(value, path);
  for (const [key, v] of Object.entries(record)) {
    if (typeof v !== 'string') invalid(`${path}.${key}`, 'must be a string');
  }
  return record as Record<string, string>;
}

/**
 * Require an absolute path.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The path.
 * @throws {UntainerError} `ERR_MANIFEST` unless it is a string starting with `/`.
 */
function absolutePath(value: unknown, path: string): string {
  const s = nonEmptyString(value, path);
  if (!s.startsWith('/')) invalid(path, 'must be an absolute path');
  return s;
}

/**
 * Require an integer of 0 or more.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The number.
 * @throws {UntainerError} `ERR_MANIFEST` for a fraction, a negative number or another type.
 */
function nonNegativeInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    invalid(path, 'must be a non-negative integer');
  }
  return value as number;
}

/**
 * Require an integer of 1 or more.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The number.
 * @throws {UntainerError} `ERR_MANIFEST` for 0, a fraction, a negative number or another type.
 */
function positiveInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    invalid(path, 'must be a positive integer');
  }
  return value as number;
}

/**
 * Require a TCP port number.
 *
 * @param value - The value to check.
 * @param path - Its place in the manifest.
 * @returns The port.
 * @throws {UntainerError} `ERR_MANIFEST` unless it is an integer from 1 to 65535.
 */
function port(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65535) {
    invalid(path, 'must be a port number from 1 to 65535');
  }
  return value as number;
}
