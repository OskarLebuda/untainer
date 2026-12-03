import { UntainerError } from "../core/errors.ts";
import type { Manifest } from "../core/manifest.ts";
import { parseProbe, type Probe } from "../core/probe.ts";
import { LogBuffer, type LogStream } from "./logs.ts";
import { quote, quoteAll } from "./shell.ts";
import type { Vm, VmProcess, VmSocket } from "./vm.ts";

/** Lifecycle of a container. */
export type ContainerState = "created" | "starting" | "running" | "exited";

/** How a container or a process ended: an exit code, or the number of the signal that killed it. */
export interface ExitStatus {
  exitCode: number | null;
  signal: number | null;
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

/** The runtime's side of a container: called once the container has exited and its files are gone. */
export interface ContainerHost {
  vm: Vm;
  released(container: Container): Promise<void>;
}

const DEFAULT_READY_TIMEOUT = 60_000;
const DEFAULT_STOP_TIMEOUT = 10_000;

/**
 * A running image. Created by `rt.run()`.
 *
 * @example
 * const web = await rt.run("hello", { name: "web" });
 * await web.ready();
 * console.log(await (await web.fetch("/")).text());
 * await web.stop();
 */
export class Container {
  readonly id: string;
  readonly name: string;
  readonly image: Manifest;
  readonly #spec: ContainerSpec;
  readonly #host: ContainerHost;
  readonly #logs = new LogBuffer();
  #state: ContainerState = "created";
  #exit: Promise<ExitStatus> | undefined;
  #exitStatus: ExitStatus | undefined;

  /** @internal Use `rt.run()`. */
  constructor(spec: ContainerSpec, host: ContainerHost) {
    this.id = spec.id;
    this.name = spec.name;
    this.image = spec.manifest;
    this.#spec = spec;
    this.#host = host;
  }

  get state(): ContainerState {
    return this.#state;
  }

  /** @internal Start PID 1. The runtime has already created the root file system. */
  async start(): Promise<void> {
    const { id, env, argv, workdir, name, user, init } = this.#spec;
    this.#state = "starting";
    const envWords = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const startScript = `exec /bin/env -i ${quoteAll(envWords)} /bin/sh /run/unc/bin/unc enter ${quoteAll([id, name, workdir])} -- ${quoteAll([...(init ? ["--init"] : []), "--user", user, "--", ...argv])}\n`;
    await this.#host.vm.sh(`/bin/cat > /run/unc/c/${quote(id)}/start.sh`, { input: startScript });
    const main = await this.#host.vm.spawn(`exec /bin/sh /run/unc/bin/unc start ${quote(id)}`);
    void this.#logs.drain(main.stdout, "stdout");
    void this.#logs.drain(main.stderr, "stderr");
    void main.stdin.close().catch(() => {});
    this.#state = "running";
    this.#exit = this.#finish(main);
  }

  async #finish(main: VmProcess): Promise<ExitStatus> {
    const status = await main.ended;
    this.#state = "exited";
    this.#exitStatus = status;
    await this.#host.vm.run(
      `/bin/sh /run/unc/bin/unc killall ${quote(this.id)}; /bin/sh /run/unc/bin/unc rm ${quote(this.id)}`,
    );
    await this.#host.released(this);
    return status;
  }

  /**
   * Wait until the container answers its probe: `opts.probe`, else the image's, else a TCP connection to its
   * first port. Without any of those it resolves once the container runs.
   *
   * @throws {UntainerError} `ERR_PROBE_TIMEOUT` after `timeout` ms (default 60 s), `ERR_CONTAINER_EXITED` if it exits first.
   */
  async ready(opts: { probe?: Probe | string; timeout?: number } = {}): Promise<void> {
    const probe =
      typeof opts.probe === "string" ? parseProbe(opts.probe) : (opts.probe ?? this.#spec.probe);
    const deadline = Date.now() + (opts.timeout ?? DEFAULT_READY_TIMEOUT);
    for (;;) {
      if (this.#state === "exited") {
        throw new UntainerError(
          "ERR_CONTAINER_EXITED",
          `container ${this.name} exited before it was ready (${describe(this.#exitStatus)})`,
        );
      }
      if (!probe || (await this.#probe(probe))) return;
      if (Date.now() >= deadline) {
        throw new UntainerError(
          "ERR_PROBE_TIMEOUT",
          `container ${this.name} did not pass its probe ${JSON.stringify(probe)} in time`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async #probe(probe: Probe): Promise<boolean> {
    try {
      if (probe.type === "tcp") {
        (await this.#host.vm.connect(probe.port)).close();
        return true;
      }
      if (probe.type === "http") {
        const res = await this.#host.vm.fetch(`http://localhost:${probe.port}${probe.path}`);
        await res.body?.cancel();
        return res.ok;
      }
      const [file = "", ...args] = probe.command;
      return (await this.exec(file, args)).exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Run a command inside the container and collect its output. A non-zero exit code is not an error. */
  async exec(file: string, args: string[] = [], opts: ExecOptions = {}): Promise<ExecResult> {
    this.#assertRunning("exec");
    const r = await this.#host.vm.run(this.#enterCommand(file, args, opts), { input: opts.input });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal };
  }

  /** Start a command inside the container on pipes. */
  async spawn(
    file: string,
    args: string[] = [],
    opts: Omit<ExecOptions, "input"> = {},
  ): Promise<Process> {
    this.#assertRunning("spawn");
    return this.#host.vm.spawn(this.#enterCommand(file, args, opts));
  }

  #enterCommand(file: string, args: string[], opts: ExecOptions): string {
    const env = { ...this.#spec.env, ...opts.env };
    const envWords = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    // BusyBox nsenter opens the -w directory before it enters the namespaces. Going through
    // /proc/PID/root resolves it on the container's own mounts, so getcwd() works inside.
    const cwd = opts.cwd ?? this.#spec.workdir;
    return (
      `P=$(/bin/sh /run/unc/bin/unc pid ${quote(this.id)}); [ -n "$P" ] || { echo "container is not running" >&2; exit 125; }; ` +
      `exec /bin/env -i ${quoteAll(envWords)} /bin/nsenter -t "$P" -m -u -i -p -r -w"/proc/$P/root"${quote(cwd)} -- /dev/.unc-helper run --user ${quote(opts.user ?? this.#spec.user)} -- ${quoteAll([file, ...args])}`
    );
  }

  /**
   * Send an HTTP request to the container. A relative URL goes to the container's first port, or `init.port`.
   *
   * @example
   * const res = await api.fetch("/health");
   */
  async fetch(input: string | URL, init: RequestInit & { port?: number } = {}): Promise<Response> {
    this.#assertRunning("fetch");
    const { port: portOption, ...rest } = init;
    const url = new URL(String(input), "http://localhost");
    const port = portOption ?? (url.port ? Number(url.port) : this.#spec.port);
    if (port === undefined) {
      throw new UntainerError(
        "ERR_UNSUPPORTED",
        `container ${this.name} has no port to fetch from; pass init.port`,
      );
    }
    url.port = String(port);
    return this.#host.vm.fetch(url.href, rest);
  }

  /** Open a TCP connection to `port` in the container. */
  async connect(port: number): Promise<VmSocket> {
    this.#assertRunning("connect");
    return this.#host.vm.connect(port);
  }

  /** The container's output line by line: what it printed so far, then live lines until it exits. */
  logs(opts: { stream?: LogStream | "both" } = {}): AsyncIterable<string> {
    return this.#logs.lines(opts.stream ?? "both");
  }

  /**
   * Stop the container: `signal` (default SIGTERM) to its PID 1, then SIGKILL to every process in it after
   * `timeout` ms (default 10 s). PID 1 of a container ignores signals it has no handler for, so programs
   * that do not handle SIGTERM are killed only after the timeout.
   */
  async stop(opts: { signal?: string; timeout?: number } = {}): Promise<ExitStatus> {
    if (!this.#exit)
      throw new UntainerError("ERR_UNSUPPORTED", `container ${this.name} was never started`);
    if (this.#state !== "exited") {
      const signal = (opts.signal ?? "TERM").replace(/^SIG/, "");
      await this.#host.vm.run(`/bin/sh /run/unc/bin/unc kill ${quote(this.id)} ${quote(signal)}`);
      const timeout = opts.timeout ?? DEFAULT_STOP_TIMEOUT;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"timeout">(
        (resolve) => (timer = setTimeout(resolve, timeout, "timeout")),
      );
      const first = await Promise.race([this.#exit, late]);
      clearTimeout(timer);
      if (first === "timeout")
        await this.#host.vm.run(`/bin/sh /run/unc/bin/unc killall ${quote(this.id)}`);
    }
    return this.wait();
  }

  /** Wait until the container has exited and its files are released. */
  wait(): Promise<ExitStatus> {
    if (!this.#exit)
      throw new UntainerError("ERR_UNSUPPORTED", `container ${this.name} was never started`);
    return this.#exit;
  }

  #assertRunning(what: string): void {
    if (this.#state !== "running") {
      throw new UntainerError(
        "ERR_CONTAINER_EXITED",
        `cannot ${what}: container ${this.name} is ${this.#state}`,
      );
    }
  }
}

function describe(status: ExitStatus | undefined): string {
  if (!status) return "unknown status";
  return status.exitCode === null ? `signal ${status.signal}` : `exit code ${status.exitCode}`;
}
