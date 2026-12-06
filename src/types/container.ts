import type { Container } from '../runtime/container.ts';
import type { Vm } from '../runtime/vm.ts';
import type { Image } from './image.ts';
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
  /**
   * While the container ran, reads asked for content that `--slim` removed from its image (the
   * guest got an I/O error, a program that maps the file a SIGBUS): the files it was in,
   * absolute paths. Empty when the image does not name them.
   */
  slimMissing?: string[];
  /**
   * While the container ran, chunks of its image could not be fetched (after their tries): the
   * guest got an I/O error, a program that maps the file a SIGBUS. For each, the URL, the host's
   * status and message, and the files of the image with data in it.
   */
  fetchFailed?: Array<{ url?: string; status?: number; message: string; files: string[] }>;
}

/** Bounds of a call into the guest. */
export interface GuestCallOptions {
  /**
   * Milliseconds. For `exec()`: for the whole command, 300000 (5 min) by default; for `spawn()`:
   * for the command to start, 30000 by default. 0: no limit. At the limit the call fails with
   * `ERR_TIMEOUT` and the command is killed; the runtime goes on working.
   */
  timeout?: number;
  /** Aborts the call (it rejects with the signal's reason) and kills the command (SIGKILL). */
  signal?: AbortSignal;
}

/** Options for a command run inside a container. */
export interface ExecOptions extends GuestCallOptions {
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
  /** The image's layer sources, which count reads of content `--slim` removed. */
  source: Image;
  env: Record<string, string>;
  argv: string[];
  workdir: string;
  /** user, uid, user:group or uid:gid, resolved in the container. */
  user: string;
  /** Run unc-helper as PID 1 (signal forwarding, reaping). */
  init: boolean;
  probe: Probe | undefined;
  port: number | undefined;
  /**
   * The container's `oom_score_adj`, unique among the runtime's containers: the kernel's line
   * about an out-of-memory kill prints it, so it tells whose process was killed.
   */
  oomTag: number;
  /**
   * Start PID 1 in a session of its own, its output and exit status in files of the guest
   * (`unc startlog`), so that the container lives on a VM snapshot and a restore.
   */
  logged?: boolean;
}

/** The runtime's side of a container. */
export interface ContainerHost {
  vm: Vm;
  /** Called once the container has exited and its files are gone. */
  released(container: Container): Promise<void>;
  /** Called once the container's exit is known (the plugins' `exit` hooks). */
  exited(container: Container, status: ExitStatus): void;
  /** Every `oom_score_adj` tag the runtime has given a container so far. */
  oomTags(): ReadonlySet<number>;
  /** Called the first time the container's `ready()` passes. */
  ready(container: Container): void;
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
