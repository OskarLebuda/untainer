import { basename, isAbsolute, resolve } from 'node:path';
import { parse } from 'yaml';
import { UntainerError } from '../core/errors.ts';
import type { ComposeProject, ComposeService, ComposeVolume } from '../types/compose.ts';

/** The keys of a service untainer reads; any other is ignored, with a warning. */
const SERVICE_KEYS = new Set(['image', 'environment', 'ports', 'volumes', 'depends_on', 'command']);

/** Top-level keys untainer reads (`version` is obsolete in compose itself, and skipped silently). */
const TOP_KEYS = new Set(['name', 'services', 'volumes', 'version']);

/**
 * An `UntainerError` for a compose file untainer cannot read.
 *
 * @param path - Where in the file.
 * @param problem - What is wrong.
 * @returns The error.
 */
function invalid(path: string, problem: string): UntainerError {
  return new UntainerError('ERR_UNSUPPORTED', `compose file: ${path} ${problem}`);
}

/**
 * Split a command line into words as a shell would: single and double quotes and backslashes,
 * without variables or globs.
 *
 * @param line - The command line.
 * @returns The words.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let has = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || word) words.push(word);
      word = '';
      has = false;
    } else {
      word += c;
    }
  }
  if (has || word) words.push(word);
  return words;
}

/**
 * Read a compose file: the subset untainer supports (`image`, `environment`, `ports`, `volumes`,
 * `depends_on`, `command` of each service, named volumes at the top), and the paths of every other
 * key, which are ignored.
 *
 * @param text - The file's YAML.
 * @param dir - Its directory: relative host paths of volumes are relative to it.
 * @param env - The host's environment, for an `environment:` entry without a value.
 * @returns The project.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a file that is not a compose file, a service
 *   without an image, or a value untainer cannot read.
 */
export function parseCompose(
  text: string,
  dir: string,
  env: Record<string, string | undefined> = {},
): ComposeProject {
  const doc = parse(text) as Record<string, unknown> | null;
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') {
    throw invalid('services', 'is missing');
  }
  const ignored: string[] = [];
  for (const key of Object.keys(doc))
    if (!TOP_KEYS.has(key) && !key.startsWith('x-')) ignored.push(key);
  const named = Object.keys((doc.volumes as Record<string, unknown> | null) ?? {});
  for (const [name, spec] of Object.entries(
    (doc.volumes as Record<string, unknown> | null) ?? {},
  )) {
    if (spec && typeof spec === 'object') {
      for (const key of Object.keys(spec)) ignored.push(`volumes.${name}.${key}`);
    }
  }
  const services: Record<string, ComposeService> = {};
  for (const [name, raw] of Object.entries(
    doc.services as Record<string, Record<string, unknown>>,
  )) {
    const at = `services.${name}`;
    if (!raw || typeof raw !== 'object') throw invalid(at, 'is not a map');
    for (const key of Object.keys(raw)) if (!SERVICE_KEYS.has(key)) ignored.push(`${at}.${key}`);
    if (typeof raw.image !== 'string' || !raw.image)
      throw invalid(`${at}.image`, 'is missing (untainer does not build: give an image)');
    const service: ComposeService = {
      image: raw.image,
      env: environment(raw.environment, `${at}.environment`, env),
      publish: [],
      ports: [],
      volumes: [],
      dependsOn: dependsOn(raw.depends_on, `${at}.depends_on`, ignored),
    };
    for (const [i, p] of list(raw.ports, `${at}.ports`).entries()) {
      const port = parsePort(p, `${at}.ports[${i}]`, ignored);
      if (!port) continue;
      service.ports.push(port.container);
      if (port.host) service.publish.push({ host: port.host, container: port.container });
    }
    for (const [i, v] of list(raw.volumes, `${at}.volumes`).entries()) {
      service.volumes.push(parseVolume(v, `${at}.volumes[${i}]`, dir, named));
    }
    if (raw.command !== undefined) {
      if (typeof raw.command === 'string') service.command = shellWords(raw.command);
      else if (Array.isArray(raw.command)) service.command = raw.command.map(String);
      else throw invalid(`${at}.command`, 'must be a string or a list');
    }
    services[name] = service;
  }
  for (const [name, s] of Object.entries(services)) {
    for (const dep of s.dependsOn) {
      if (!services[dep])
        throw invalid(`services.${name}.depends_on`, `names ${dep}, which is not a service`);
    }
  }
  return {
    name: typeof doc.name === 'string' && doc.name ? doc.name : basename(resolve(dir)),
    services,
    volumes: named,
    ignored,
  };
}

/**
 * A list, or nothing.
 *
 * @param value - The value.
 * @param path - Where it is.
 * @returns Its items.
 * @throws {UntainerError} For anything but a list.
 */
function list(value: unknown, path: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(path, 'must be a list');
  return value;
}

/**
 * `environment:`, a map or a list of `KEY=VALUE`; a key without a value takes the host's.
 *
 * @param value - The value.
 * @param path - Where it is.
 * @param host - The host's environment.
 * @returns The variables.
 * @throws {UntainerError} For another shape.
 */
function environment(
  value: unknown,
  path: string,
  host: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = String(item);
      const at = text.indexOf('=');
      if (at > 0) out[text.slice(0, at)] = text.slice(at + 1);
      else if (host[text] !== undefined) out[text] = host[text]!;
    }
    return out;
  }
  if (typeof value !== 'object') throw invalid(path, 'must be a map or a list');
  for (const [k, v] of Object.entries(value)) {
    if (v === null || v === undefined) {
      if (host[k] !== undefined) out[k] = host[k]!;
    } else out[k] = String(v);
  }
  return out;
}

/**
 * `depends_on:`, a list of services or a map of them to conditions; any condition is read as
 * "ready": its probe passed.
 *
 * @param value - The value.
 * @param path - Where it is.
 * @param ignored - Where to note conditions other than started or healthy.
 * @returns The services.
 * @throws {UntainerError} For another shape.
 */
function dependsOn(value: unknown, path: string, ignored: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'object') throw invalid(path, 'must be a list or a map');
  for (const [name, spec] of Object.entries(
    value as Record<string, { condition?: string } | null>,
  )) {
    const condition = spec?.condition;
    if (condition && condition !== 'service_started' && condition !== 'service_healthy') {
      ignored.push(`${path}.${name}.condition`);
    }
  }
  return Object.keys(value);
}

/**
 * One entry of `ports:`: `CONTAINER`, `HOST:CONTAINER`, `IP:HOST:CONTAINER`, or the long form
 * `{ target, published }`. UDP ports and ranges are not supported.
 *
 * @param value - The entry.
 * @param path - Where it is.
 * @param ignored - Where to note what is not supported.
 * @returns The ports, or undefined for an entry that is ignored.
 * @throws {UntainerError} For a port that is not a number.
 */
function parsePort(
  value: unknown,
  path: string,
  ignored: string[],
): { host?: number; container: number } | undefined {
  if (value && typeof value === 'object') {
    const v = value as { target?: unknown; published?: unknown; protocol?: unknown };
    if (v.protocol && v.protocol !== 'tcp') {
      ignored.push(path);
      return undefined;
    }
    const container = Number(v.target);
    const host = v.published === undefined ? undefined : Number(v.published);
    if (!Number.isInteger(container) || (host !== undefined && !Number.isInteger(host))) {
      throw invalid(path, 'must have numeric target and published ports');
    }
    return { ...(host ? { host } : {}), container };
  }
  const text = String(value);
  if (text.endsWith('/udp') || text.includes('-')) {
    ignored.push(path);
    return undefined;
  }
  const parts = text.replace(/\/tcp$/, '').split(':');
  const numbers = parts.slice(-2).map(Number);
  if (numbers.some((n) => !Number.isInteger(n) || n < 1 || n > 65535)) {
    throw invalid(path, `is not a port: ${text}`);
  }
  return parts.length === 1
    ? { container: numbers[0]! }
    : { host: numbers[0]!, container: numbers[1]! };
}

/**
 * One entry of a service's `volumes:`: `SOURCE:TARGET[:ro]` (a path is a host directory, a name
 * a named volume) or the long form `{ type, source, target, read_only }`.
 *
 * @param value - The entry.
 * @param path - Where it is.
 * @param dir - The compose file's directory.
 * @param named - The named volumes of the file.
 * @returns The volume.
 * @throws {UntainerError} For a target that is not absolute or an unknown named volume.
 */
function parseVolume(value: unknown, path: string, dir: string, named: string[]): ComposeVolume {
  let source: string | undefined;
  let target: string;
  let readOnly = false;
  let type: string | undefined;
  if (value && typeof value === 'object') {
    const v = value as { type?: string; source?: string; target?: string; read_only?: boolean };
    type = v.type;
    source = v.source;
    target = String(v.target ?? '');
    readOnly = Boolean(v.read_only);
  } else {
    const parts = String(value).split(':');
    if (parts.length === 1) target = parts[0]!;
    else {
      source = parts[0];
      target = parts[1]!;
      readOnly = parts[2] === 'ro';
    }
  }
  if (!target.startsWith('/')) throw invalid(path, `has a target that is not absolute: ${target}`);
  if (type === 'tmpfs' || (!source && type !== 'volume')) {
    // an anonymous volume lasts as long as its container here: a tmpfs
    return { type: 'tmpfs', target };
  }
  const isPath = type === 'bind' || /^(\.|\/|~)/.test(source ?? '');
  if (isPath) {
    const home = process.env.HOME ?? '';
    const expanded = source!.startsWith('~') ? `${home}${source!.slice(1)}` : source!;
    return {
      type: 'bind',
      source: isAbsolute(expanded) ? expanded : resolve(dir, expanded),
      target,
      readOnly,
    };
  }
  if (!named.includes(source!))
    throw invalid(path, `names volume ${source}, which the file does not declare`);
  return { type: 'volume', name: source!, target, readOnly };
}
