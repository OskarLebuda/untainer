import type { Container } from '../runtime/container.ts';
import type { Vm } from '../runtime/vm.ts';
import type { Manifest } from './manifest.ts';
import type { Probe } from './probe.ts';

/** Lifecycle of a container. */
export type ContainerState = 'created' | 'starting' | 'running' | 'exited';

/** How a container or a process ended: an exit code, or the number of the signal that killed it. */
export interface ExitStatus {
  exitCode: number | null;
  signal: number | null;
  /**
   * The guest ran out of memory and its kernel killed a process of the container (the main
   * process ended with SIGKILL, or 137 under init, without a `stop()`).
   */
  oomKilled?: boolean;
  /** The kernel's line about the kill, such as `Out of memory: Killed process 119 (awk) ...`. */
  oomMessage?: string;
}

/** Options for a command run inside a container. */
export interface ExecOptions {
  /** user, uid, user:group or uid:gid. Default: the container's user. */
  user?: string;
  /** Added to the container's environment. */
  env?: Record<string, string>;
  /** Working directory inside the container. Default: the container's. */
  cwd?: string;
  /** Bytes for stdin (strings are UTF-8), then end of file. */
  input?: string | Uint8Array;
}

/** What a command printed and how it ended. */
export interface ExecResult extends ExitStatus {
  stdout: string;
  stderr: string;
}

/** A command running inside a container, on pipes. */
export interface Process {
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly ended: Promise<ExitStatus>;
  kill(signal?: string): void;
}

/** What `run()` decided for a container; built by the runtime. */
export interface ContainerSpec {
  id: string;
  name: string;
  manifest: Manifest;
  env: Record<string, string>;
  argv: string[];
  workdir: string;
  /** user, uid, user:group or uid:gid, resolved in the container. */
  user: string;
  /** Run unc-helper as PID 1 (signal forwarding, reaping). */
  init: boolean;
  probe: Probe | undefined;
  port: number | undefined;
}

/** The runtime's side of a container. */
export interface ContainerHost {
  vm: Vm;
  /** Called once the container has exited and its files are gone. */
  released(container: Container): Promise<void>;
}

/** A container port published on the host (Node only). */
export interface PublishedPort {
  /** `http://127.0.0.1:<hostPort>/` (the scheme only names the address; any TCP protocol works). */
  readonly url: string;
  /** The host's port, as bound (useful with a requested port of 0). */
  readonly hostPort: number;
  /** The container's port. */
  readonly containerPort: number;
  /**
   * Stop listening and close every connection passed so far.
   *
   * @returns A promise that settles once the listener is closed.
   */
  close(): Promise<void>;
}

/** What to publish: a host port for a container port. */
export interface PublishOptions {
  /** The host's port; 0 picks a free one. */
  hostPort: number;
  /** The container's port. */
  containerPort: number;
  /** The host address to listen on. Default `127.0.0.1`: only this machine reaches it. */
  host?: string;
}
