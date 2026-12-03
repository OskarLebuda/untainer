import { UntainerError } from './errors.ts';

/** A readiness check for a container. */
export type Probe =
  /** A TCP connection to the port on the guest's loopback succeeds. */
  | { type: 'tcp'; port: number }
  /** An HTTP GET to the port and path answers with a 2xx status. */
  | { type: 'http'; port: number; path: string }
  /** The command, run in the container, exits with 0. */
  | { type: 'exec'; command: string[] };

/**
 * Parse a probe string: `tcp:<port>`, `http:<port><path>` or `exec:<command>`.
 * The command of `exec:` is split on whitespace; pass a `Probe` object for arguments with spaces.
 *
 * @throws {UntainerError} `ERR_PROBE` for anything else.
 * @example
 * parseProbe("tcp:5432");          // { type: "tcp", port: 5432 }
 * parseProbe("http:8080/health");  // { type: "http", port: 8080, path: "/health" }
 * parseProbe("exec:pg_isready -q"); // { type: "exec", command: ["pg_isready", "-q"] }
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

function probePort(value: string, text: string): number {
  const port = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(port >= 1 && port <= 65535)) badProbe(text, 'needs a port number from 1 to 65535');
  return port;
}

function badProbe(text: string, problem: string): never {
  throw new UntainerError('ERR_PROBE', `invalid probe ${JSON.stringify(text)}: ${problem}`);
}
