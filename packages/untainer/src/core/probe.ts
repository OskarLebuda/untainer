import type { Probe } from '../types/probe.ts';
import { UntainerError } from './errors.ts';

/**
 * Parse a probe written as text: `tcp:<port>`, `http:<port><path>` or `exec:<command>`.
 * The command of `exec:` is split on whitespace; pass a `Probe` object for arguments with spaces.
 *
 * @param text - The probe as written in a manifest or on the command line.
 * @returns The probe as an object.
 * @throws {UntainerError} `ERR_PROBE` when the text is none of the three forms or has a bad port.
 * @example
 * parseProbe('tcp:5432');           // { type: 'tcp', port: 5432 }
 * parseProbe('http:8080/health');   // { type: 'http', port: 8080, path: '/health' }
 * parseProbe('exec:pg_isready -q'); // { type: 'exec', command: ['pg_isready', '-q'] }
 */
export function parseProbe(text: string): Probe {
  const colon = text.indexOf(':');
  const type = colon < 0 ? text : text.slice(0, colon);
  const rest = colon < 0 ? '' : text.slice(colon + 1);
  if (type === 'tcp') return { type, port: probePort(rest, text) };
  if (type === 'http') {
    const slash = rest.indexOf('/');
    const port = probePort(slash < 0 ? rest : rest.slice(0, slash), text);
    return { type, port, path: slash < 0 ? '/' : rest.slice(slash) };
  }
  if (type === 'exec') {
    const command = rest.trim().split(/\s+/).filter(Boolean);
    if (command.length === 0) badProbe(text, 'exec: needs a command');
    return { type, command };
  }
  return badProbe(text, 'must start with tcp:, http: or exec:');
}

/**
 * Read the port part of a probe.
 *
 * @param value - The digits after the probe type.
 * @param text - The whole probe, for the error message.
 * @returns The port number.
 * @throws {UntainerError} `ERR_PROBE` unless `value` is a number from 1 to 65535.
 */
function probePort(value: string, text: string): number {
  const port = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(port >= 1 && port <= 65535)) badProbe(text, 'needs a port number from 1 to 65535');
  return port;
}

/**
 * Throw the error for a probe that cannot be parsed.
 *
 * @param text - The whole probe.
 * @param problem - What is wrong with it.
 * @returns Never; it always throws.
 * @throws {UntainerError} `ERR_PROBE`, always.
 */
function badProbe(text: string, problem: string): never {
  throw new UntainerError('ERR_PROBE', `invalid probe ${JSON.stringify(text)}: ${problem}`);
}
