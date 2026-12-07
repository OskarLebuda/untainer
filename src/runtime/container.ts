import { UntainerError } from '../core/errors.ts';
import { parseProbe } from '../core/probe.ts';
import type {
  ContainerHost,
  ContainerSpec,
  ContainerState,
  ExecOptions,
  ExecResult,
  ExitStatus,
  Process,
} from '../types/container.ts';
import type { LogStream } from '../types/logs.ts';
import type { Manifest } from '../types/manifest.ts';
import type { Probe } from '../types/probe.ts';
import type { VmProcess, VmSocket } from '../types/vm.ts';
import { LogBuffer } from './logs.ts';
import { quote, quoteAll } from './shell.ts';

const DEFAULT_READY_TIMEOUT = 60_000;
const DEFAULT_STOP_TIMEOUT = 10_000;
/** Milliseconds an `exec()` may take, unless the caller says. */
const DEFAULT_EXEC_TIMEOUT = 300_000;
/** Milliseconds one probe may take, at most: a probe that gets no answer is tried again. */
const PROBE_ATTEMPT_TIMEOUT = 10_000;
/** How long an exit by SIGKILL waits for the console's line about an out-of-memory kill. */
const OOM_LINE_WAIT = 2000;
/** How long the console has to be quiet about memory before a cleanup after a kill, and at most. */
const OOM_QUIET = 2000;
const OOM_QUIET_MAX = 30_000;

/**
 * A running image. Created by `rt.run()`.
 *
 * @example
 * const web = await rt.run('hello', { name: 'web' });
 * await web.ready();
 * console.log(await (await web.fetch('/')).text());
 * await web.stop();
 */
export class Container {
  readonly id: string;
  readonly name: string;
  readonly image: Manifest;
  readonly #spec: ContainerSpec;
  readonly #host: ContainerHost;
  readonly #logs = new LogBuffer();
  #state: ContainerState = 'created';
  #exit: Promise<ExitStatus> | undefined;
  /** Out-of-memory kills on the console when the container started. */
  #oomKillsBefore = 0;
  /** Reads of removed chunks each layer had counted when the container started. */
  #removedReadsBefore: number[] = [];
  /** Chunks each layer had failed to fetch when the container started. */
  #fetchFailuresBefore: number[] = [];
  /** `stop()` was called: a SIGKILL after it is the stop's, not the kernel's. */
  #stopping = false;
  #exitStatus: ExitStatus | undefined;
  /** The VM stopped answering while the container ran: its end is not known. */
  #vmDead: UntainerError | undefined;
  /** A `ready()` has passed: the host was told. */
  #wasReady = false;

  /**
   * Prepare a container. Internal: use `rt.run()`, which also creates its root file system.
   *
   * @param spec - Everything `run()` decided: command, environment, user, probe.
   * @param host - The runtime's VM and its release hook.
   * @returns The container, in state `created`.
   */
  constructor(spec: ContainerSpec, host: ContainerHost) {
    this.id = spec.id;
    this.name = spec.name;
    this.image = spec.manifest;
    this.#spec = spec;
    this.#host = host;
  }

  /**
   * Where the container is in its life: `created`, `starting`, `running` or `exited`.
   *
   * @returns The current state.
   */
  get state(): ContainerState {
    return this.#state;
  }

  /**
   * Start the container's PID 1. Internal: called by `rt.run()` once the root file system
   * exists. The host writes `start.sh` with the exact environment and command, quoted, so the
   * guest script never has to parse them.
   *
   * @returns A promise that settles once the main process runs in the container's root (or has
   *   ended already).
   * @throws {UntainerError} `ERR_VM` when the guest cannot write the start script.
   */
  async start(): Promise<void> {
    const { id, env, argv, workdir, name, user, init } = this.#spec;
    this.#state = 'starting';
    // the command gets the container's tag; unc-helper as its init keeps the infrastructure's
    const helperArgs = [
      ...(init ? ['--init'] : []),
      '--oom-score-adj',
      String(this.#spec.oomTag),
      '--user',
      user,
      '--',
      ...argv,
    ];
    const startScript =
      `exec /bin/env -i ${quoteAll(envWords(env))} ` +
      `/bin/sh /run/unc/bin/unc enter ${quoteAll([id, name, workdir])} -- ${quoteAll(helperArgs)}\n`;
    await this.#host.vm.sh(`/bin/cat > /run/unc/c/${quote(id)}/start.sh`, { input: startScript });
    this.#oomKillsBefore = this.#host.vm.console.kills.length;
    this.#removedReadsBefore = this.#spec.source.layers.map((l) => l.removedReads?.().length ?? 0);
    this.#fetchFailuresBefore = this.#spec.source.layers.map(
      (l) => l.fetchFailures?.().length ?? 0,
    );
    let main: VmProcess;
    if (this.#spec.logged) {
      // a resume reads the environment back from here: the manifest does not carry its values
      await this.#host.vm.sh(`/bin/cat > /run/unc/c/${quote(id)}/env.json`, {
        input: JSON.stringify(env),
      });
      await this.#host.vm.run(`/bin/sh /run/unc/bin/unc startlog ${quote(id)}`);
      main = await this.#host.vm.logged(id);
    } else {
      main = await this.#host.vm.spawn(`exec /bin/sh /run/unc/bin/unc start ${quote(id)}`);
    }
    void this.#logs.drain(main.stdout, 'stdout');
    void this.#logs.drain(main.stderr, 'stderr');
    void main.stdin.close().catch(() => {});
    this.#state = 'running';
    this.#exit = this.#finish(main);
    // nobody may be waiting yet: a VM that dies is reported to whoever waits, not as unhandled
    this.#exit.catch(() => {});
    // PID 1 sets up the container's mounts, then pivots into its root: exec() enters it there,
    // so run() returns once it is (or once it ended, for a command that ends at once)
    await Promise.race([
      this.#host.vm.run(`/bin/sh /run/unc/bin/unc waitpid ${quote(id)}`).catch(() => {}),
      main.ended,
    ]);
  }

  /**
   * Take over a container that runs already, in a VM resumed from a snapshot: its output (from its
   * start) and its end come from the guest's files (`unc startlog`). Internal: called by the
   * runtime of a warm start.
   *
   * @returns A promise that settles once its output and end are followed.
   * @throws {UntainerError} What `Vm.logged()` throws.
   */
  async adopt(): Promise<void> {
    this.#oomKillsBefore = this.#host.vm.console.kills.length;
    this.#removedReadsBefore = this.#spec.source.layers.map((l) => l.removedReads?.().length ?? 0);
    this.#fetchFailuresBefore = this.#spec.source.layers.map(
      (l) => l.fetchFailures?.().length ?? 0,
    );
    const main = await this.#host.vm.logged(this.#spec.id);
    void this.#logs.drain(main.stdout, 'stdout');
    void this.#logs.drain(main.stderr, 'stderr');
    this.#state = 'running';
    this.#exit = this.#finish(main);
    this.#exit.catch(() => {});
  }

  /**
   * Internal: the values `rt.run()` started this container with, for a snapshot of its VM.
   *
   * @returns Its id, name, environment, command, working directory, user, init, probe and port.
   */
  get spec(): Readonly<ContainerSpec> {
    return this.#spec;
  }

  /**
   * Wait for the main process to end, then clean up: kill what is left in the container's
   * cgroup, unmount its root, and let the runtime release its layers.
   *
   * @param main - The container's main process.
   * @returns How the main process ended.
   */
  async #finish(main: VmProcess): Promise<ExitStatus> {
    // a VM that stops answering may never report the end: the container ends with the VM
    const ended = await Promise.race([main.ended, this.#host.vm.died]);
    if (ended instanceof UntainerError) {
      this.#state = 'exited';
      this.#vmDead = ended;
      await this.#host.released(this).catch(() => {});
      throw ended;
    }
    let status: ExitStatus = ended;
    // what follows explains the exit from what the host knows, without asking the guest
    if (!this.#stopping && (status.signal === 9 || status.exitCode === 137)) {
      const kill = await this.#oomKillOf();
      if (kill) status = { ...status, oomKilled: true, oomMessage: kill };
    }
    const missing = await this.#slimMissing().catch(() => undefined);
    if (missing) status = { ...status, slimMissing: missing };
    const failed = await this.#fetchFailed().catch(() => undefined);
    if (failed) status = { ...status, fetchFailed: failed };
    this.#state = 'exited';
    this.#exitStatus = status;
    this.#host.exited(this, status);
    // the exit is known: a cleanup the VM cannot finish (it is shutting down) does not change it
    try {
      // a guest that just ran out of memory is asked nothing until its console has been quiet
      // about it for a while: a new command in the middle of it can cost the guest its terminal
      // server for good (untainer-spec/docs/findings.md)
      if (status.oomKilled) await this.#host.vm.console.quiet(OOM_QUIET, OOM_QUIET_MAX);
      await this.#host.vm.run(
        `/bin/sh /run/unc/bin/unc killall ${quote(this.id)}; /bin/sh /run/unc/bin/unc rm ${quote(this.id)}`,
      );
      await this.#host.released(this);
    } catch {
      // the VM went away first; nothing is left to clean up in it
    }
    return status;
  }

  /**
   * What the container could not read because `--slim` removed it from its image: the files with
   * content in the removed chunks that reads asked for since the container started.
   *
   * @returns The files (empty when the image does not name them), or undefined for none.
   */
  async #slimMissing(): Promise<string[] | undefined> {
    const source = this.#spec.source;
    const layers = source.layers;
    let any = false;
    const files = new Set<string>();
    for (const [i, layer] of layers.entries()) {
      const chunks = (layer.removedReads?.() ?? []).slice(this.#removedReadsBefore[i] ?? 0);
      if (!chunks.length) continue;
      any = true;
      for (const f of (await source.removedFiles?.(i, chunks).catch(() => [])) ?? []) files.add(f);
    }
    return any ? [...files].sort() : undefined;
  }

  /**
   * What the container could not read because chunks of its image could not be fetched since it
   * started: each failure, with the files of the image it held data of.
   *
   * @returns The failures, or undefined for none.
   */
  async #fetchFailed(): Promise<ExitStatus['fetchFailed']> {
    const out: NonNullable<ExitStatus['fetchFailed']> = [];
    // the erofs reader is loaded only here, on the path of an error, not with every start
    let filesAt: typeof import('./erofs-files.ts').filesAt | undefined;
    for (const [i, layer] of this.#spec.source.layers.entries()) {
      for (const f of (layer.fetchFailures?.() ?? []).slice(this.#fetchFailuresBefore[i] ?? 0)) {
        filesAt ??= (await import('./erofs-files.ts')).filesAt;
        const files = await filesAt(layer, [f.range]).catch(() => []);
        out.push({
          ...(f.url ? { url: f.url } : {}),
          ...(f.status ? { status: f.status } : {}),
          message: f.message,
          files,
        });
      }
    }
    return out.length ? out : undefined;
  }

  /**
   * The error for a container that could not read its image because chunks could not be fetched.
   *
   * @param failed - From `#fetchFailed()`.
   * @returns `ERR_FETCH`, naming the files and the first failure.
   */
  #fetchError(failed: NonNullable<ExitStatus['fetchFailed']>): UntainerError {
    const files = [...new Set(failed.flatMap((f) => f.files))].sort();
    const named = files.length
      ? `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`
      : 'files the image does not name';
    return new UntainerError(
      'ERR_FETCH',
      `container ${this.name} could not read ${named}: ${failed[0]!.message}` +
        (failed.length > 1 ? ` (and ${failed.length - 1} more chunks)` : ''),
    );
  }

  /**
   * The error for a container that read what `--slim` removed from its image.
   *
   * @param files - The files, from `#slimMissing()`.
   * @returns `ERR_SLIM`, naming them, with what to do.
   */
  #slimError(files: string[]): UntainerError {
    const named = files.length
      ? files.slice(0, 5).join(', ') + (files.length > 5 ? ` and ${files.length - 5} more` : '')
      : 'files the image does not name';
    return new UntainerError(
      'ERR_SLIM',
      `container ${this.name} read what --slim removed from its image: ${named}. ` +
        `Build the image with ${
          files.length
            ? files
                .slice(0, 3)
                .map((f) => `--keep ${f}`)
                .join(' ')
            : '--keep <path>'
        }, ` +
        `or with --slim (whole files) instead of --slim=chunks.`,
    );
  }

  /**
   * The error for a container the kernel killed because the guest ran out of memory.
   *
   * @returns `ERR_OOM`, with the kernel's line and the guest's memory.
   */
  #outOfMemory(): UntainerError {
    const memory = this.#host.vm.kernel.memoryMiB;
    return new UntainerError(
      'ERR_OOM',
      `container ${this.name} ran out of memory: ${this.#exitStatus?.oomMessage ?? 'the guest kernel killed it'}. ` +
        `The VM has ${memory} MiB shared by all its containers, and the kernel kills the largest ` +
        `process, which may not be the one that allocated; give it more with ` +
        `createRuntime({ memoryMiB }) (untainer run --memory), or build the image with a probe so that ` +
        `it records what it needs.`,
    );
  }

  /**
   * The kernel's line about killing a process of this container because memory ran out, read
   * from the console on the host: the guest is not asked, since it may have no memory left to
   * start a process. Every process the container's command starts carries the container's tag as
   * its `oom_score_adj`, which the line prints. Of the container's kills since it started, the last
   * one of a process named as the command is taken (the command's own, which ended it), else the
   * last one. A process that changed its own `oom_score_adj` is matched by the command's name,
   * among kills that carry no tag the runtime gave.
   *
   * @returns The line, or undefined.
   */
  async #oomKillOf(): Promise<string | undefined> {
    const tag = this.#spec.oomTag;
    const command = this.#spec.argv[0]?.split('/').at(-1)?.slice(0, 15);
    const tags = this.#host.oomTags();
    const kills = await this.#host.vm.console.killsAfter(
      this.#oomKillsBefore,
      (k) => k.adj === tag || (k.name === command && k.adj !== 0 && !tags.has(k.adj)),
      OOM_LINE_WAIT,
    );
    return (kills.findLast((k) => k.name === command) ?? kills.at(-1))?.line;
  }

  /**
   * Wait until the container answers its probe: `opts.probe`, else the image's, else a TCP
   * connection to its first port. Without any of those it resolves once the container runs.
   * The probe is retried every 100 ms.
   *
   * @param opts - `probe`: a probe to use instead; `timeout`: milliseconds, 60 s by default.
   * @returns A promise that settles once the probe passed.
   * @throws {UntainerError} `ERR_PROBE_TIMEOUT` when the probe does not pass in time (`ERR_OOM`
   *   when the guest ran out of memory just before), `ERR_CONTAINER_EXITED` when the container
   *   exits first, `ERR_PROBE` for an invalid probe.
   */
  async ready(opts: { probe?: Probe | string; timeout?: number } = {}): Promise<void> {
    const probe =
      typeof opts.probe === 'string' ? parseProbe(opts.probe) : (opts.probe ?? this.#spec.probe);
    const deadline = Date.now() + (opts.timeout ?? DEFAULT_READY_TIMEOUT);
    for (;;) {
      if (this.#host.vm.dead) throw this.#host.vm.dead;
      if (this.#state === 'exited') {
        if (this.#vmDead) throw this.#vmDead;
        if (this.#exitStatus?.oomKilled) throw this.#outOfMemory();
        if (this.#exitStatus?.slimMissing) throw this.#slimError(this.#exitStatus.slimMissing);
        if (this.#exitStatus?.fetchFailed) throw this.#fetchError(this.#exitStatus.fetchFailed);
        throw new UntainerError(
          'ERR_CONTAINER_EXITED',
          `container ${this.name} exited before it was ready (${describe(this.#exitStatus)})`,
        );
      }
      if (!probe || (await this.#probe(probe, deadline - Date.now()))) {
        if (!this.#wasReady) {
          this.#wasReady = true;
          this.#host.ready(this);
        }
        return;
      }
      if (Date.now() >= deadline) {
        // a guest out of memory may not answer the probe at all
        const oom = this.#host.vm.console.recentOom();
        if (oom) {
          throw new UntainerError(
            'ERR_OOM',
            `container ${this.name} did not pass its probe ${JSON.stringify(probe)} in time, and ` +
              `the guest ran out of memory just before (${oom}). The VM has ` +
              `${this.#host.vm.kernel.memoryMiB} MiB shared by all its containers; give it more ` +
              `with createRuntime({ memoryMiB }) (untainer run --memory).`,
          );
        }
        // a container that hangs on content --slim removed says so, not only that it is late
        const missing = await this.#slimMissing();
        if (missing) throw this.#slimError(missing);
        const failed = await this.#fetchFailed();
        if (failed) throw this.#fetchError(failed);
        throw new UntainerError(
          'ERR_PROBE_TIMEOUT',
          `container ${this.name} did not pass its probe ${JSON.stringify(probe)} in time`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * Try a probe once, for at most `PROBE_ATTEMPT_TIMEOUT` and what is left of `ready()`'s time.
   *
   * @param probe - The probe.
   * @param left - Milliseconds `ready()` has left.
   * @returns True when it passed; any error, and no answer in time, count as not passed.
   */
  async #probe(probe: Probe, left: number): Promise<boolean> {
    const timeout = Math.max(1, Math.min(PROBE_ATTEMPT_TIMEOUT, left));
    const signal = AbortSignal.timeout(timeout);
    try {
      if (probe.type === 'tcp') {
        (await this.#host.vm.connect(probe.port, { timeout, signal })).close();
        return true;
      }
      if (probe.type === 'http') {
        const res = await this.#host.vm.fetch(`http://localhost:${probe.port}${probe.path}`, {
          signal,
        });
        await res.body?.cancel();
        return res.ok;
      }
      const [file = '', ...args] = probe.command;
      return (await this.exec(file, args, { timeout })).exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * **It ends after 5 minutes by default** (`ERR_TIMEOUT`, and the command is killed): give a long
   * command (`pg_dump`, a build, a test suite) a `timeout` in milliseconds, or `timeout: 0` for
   * none.
   *
   * Run a command inside the container (its namespaces, root, user and environment) and collect
   * its output. A non-zero exit code is a result, not an error.
   *
   * @param file - The program, looked up on the container's PATH.
   * @param args - Its arguments.
   * @param opts - Another user, extra environment, working directory, or stdin; `timeout`
   *   (milliseconds for the whole command, 5 min by default, 0 for none) and `signal`.
   * @returns The output and how the command ended. Exit code 125 means untainer could not start
   *   it (for example an unknown user), 127 that the program was not found.
   * @throws {UntainerError} `ERR_CONTAINER_EXITED` when the container is not running,
   *   `ERR_TIMEOUT` at the timeout (the command is killed; the runtime goes on), `ERR_VM` or
   *   `ERR_OOM` when the VM stops answering meanwhile; the signal's reason when it aborts.
   */
  async exec(file: string, args: string[] = [], opts: ExecOptions = {}): Promise<ExecResult> {
    this.#assertRunning('exec');
    const r = await this.#host.vm.run(this.#enterCommand(file, args, opts), {
      input: opts.input,
      timeout: opts.timeout ?? DEFAULT_EXEC_TIMEOUT,
      signal: opts.signal,
      hint:
        'For a long command (a dump, a build, a test suite), give exec() a longer timeout in ' +
        'milliseconds, { timeout: 1_800_000 }, or { timeout: 0 } for none.',
    });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal };
  }

  /**
   * Start a command inside the container on pipes and return at once. Read both stdout and
   * stderr, or cancel the one you do not need: the command blocks once its output is not read.
   *
   * @param file - The program, looked up on the container's PATH.
   * @param args - Its arguments.
   * @param opts - Another user, extra environment or working directory; `timeout`
   *   (milliseconds for the command to start, 30 s by default) and `signal` (aborts the start,
   *   and kills the command once it runs).
   * @returns The running process.
   * @throws {UntainerError} `ERR_CONTAINER_EXITED` when the container is not running,
   *   `ERR_TIMEOUT` when it does not start in time, `ERR_VM` or `ERR_OOM` when the VM stops
   *   answering; the signal's reason when it aborts first.
   */
  async spawn(
    file: string,
    args: string[] = [],
    opts: Omit<ExecOptions, 'input'> = {},
  ): Promise<Process> {
    this.#assertRunning('spawn');
    return this.#host.vm.spawn(this.#enterCommand(file, args, opts), {
      timeout: opts.timeout,
      signal: opts.signal,
    });
  }

  /**
   * Build the guest command that enters the running container and starts a program in it.
   * BusyBox `nsenter` opens the `-w` directory before it enters the namespaces; going through
   * `/proc/PID/root` resolves it on the container's own mounts, so `getcwd()` works inside.
   *
   * @param file - The program.
   * @param args - Its arguments.
   * @param opts - User, environment and working directory overrides.
   * @returns Shell code for the guest.
   */
  #enterCommand(file: string, args: string[], opts: ExecOptions): string {
    const env = envWords({ ...this.#spec.env, ...opts.env });
    const cwd = opts.cwd ?? this.#spec.workdir;
    const user = opts.user ?? this.#spec.user;
    return (
      `P=$(/bin/sh /run/unc/bin/unc pid ${quote(this.id)}); ` +
      `[ -n "$P" ] || { echo "container is not running" >&2; exit 125; }; ` +
      `exec /bin/env -i ${quoteAll(env)} /bin/nsenter -t "$P" -m -u -i -p -r -w"/proc/$P/root"${quote(cwd)} ` +
      `-- /dev/.unc-helper run --user ${quote(user)} -- ${quoteAll([file, ...args])}`
    );
  }

  /**
   * Send an HTTP request to a server in the container. A relative URL goes to the container's
   * first port; `init.port` or a port in the URL picks another.
   *
   * @param input - A path such as `/health`, or a URL.
   * @param init - As for `fetch()`, plus `port`.
   * @returns The response, with a streaming body.
   * @throws {UntainerError} `ERR_CONTAINER_EXITED` when the container is not running,
   *   `ERR_UNSUPPORTED` when neither the image nor the call names a port.
   * @example
   * const res = await api.fetch('/health');
   */
  async fetch(input: string | URL, init: RequestInit & { port?: number } = {}): Promise<Response> {
    this.#assertRunning('fetch');
    const { port: portOption, ...rest } = init;
    const url = new URL(String(input), 'http://localhost');
    const port = portOption ?? (url.port ? Number(url.port) : this.#spec.port);
    if (port === undefined) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `container ${this.name} has no port to fetch from; pass init.port`,
      );
    }
    url.port = String(port);
    return this.#host.vm.fetch(url.href, rest);
  }

  /**
   * Open a TCP connection to a port in the container.
   *
   * @param port - The port.
   * @returns The connection.
   * @throws {UntainerError} `ERR_CONTAINER_EXITED` when the container is not running.
   */
  async connect(port: number): Promise<VmSocket> {
    this.#assertRunning('connect');
    return this.#host.vm.connect(port);
  }

  /**
   * The container's output line by line: what it printed so far (the last 10,000 lines), then
   * new lines as they come, until it exits.
   *
   * @param opts - `stream`: `stdout`, `stderr` or `both` (the default).
   * @returns An async iterable of lines without their line endings.
   */
  logs(opts: { stream?: LogStream | 'both' } = {}): AsyncIterable<string> {
    return this.#logs.lines(opts.stream ?? 'both');
  }

  /**
   * Stop the container: `signal` (SIGTERM by default) to its PID 1, then SIGKILL to every
   * process in it after `timeout`. With init (the default), the signal reaches the command
   * itself. With `init: false`, a command that has no handler for it ignores it, as any PID 1
   * does, and is killed only after the timeout.
   *
   * @param opts - `signal`: name such as `TERM` or `SIGINT`; `timeout`: milliseconds, 10 s by default.
   * @returns How the container ended, once its mounts are released.
   * @throws {UntainerError} `ERR_UNSUPPORTED` when the container was never started; `ERR_OOM` or
   *   `ERR_VM` when the VM stopped answering.
   */
  async stop(opts: { signal?: string; timeout?: number } = {}): Promise<ExitStatus> {
    const exit = this.#started();
    if (this.#state !== 'exited') {
      this.#stopping = true;
      const signal = (opts.signal ?? 'TERM').replace(/^SIG/, '');
      await this.#host.vm.run(`/bin/sh /run/unc/bin/unc kill ${quote(this.id)} ${quote(signal)}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(resolve, opts.timeout ?? DEFAULT_STOP_TIMEOUT, 'timeout');
      });
      const first = await Promise.race([exit, late]);
      clearTimeout(timer);
      if (first === 'timeout') {
        await this.#host.vm.run(`/bin/sh /run/unc/bin/unc killall ${quote(this.id)}`);
      }
    }
    return exit;
  }

  /**
   * Wait until the container has exited and its mounts are released.
   *
   * @returns How the main process ended: exit code, or the signal that killed it.
   * @throws {UntainerError} `ERR_UNSUPPORTED` when the container was never started; `ERR_OOM` or
   *   `ERR_VM` when the VM stopped answering first (the end is then not known).
   */
  wait(): Promise<ExitStatus> {
    return this.#started();
  }

  /**
   * The promise of the container's exit.
   *
   * @returns It, once `start()` has run.
   * @throws {UntainerError} `ERR_UNSUPPORTED` when the container was never started.
   */
  #started(): Promise<ExitStatus> {
    if (!this.#exit) {
      throw new UntainerError('ERR_UNSUPPORTED', `container ${this.name} was never started`);
    }
    return this.#exit;
  }

  /**
   * Refuse to act on a container that is not running.
   *
   * @param what - The operation, for the message.
   * @returns Nothing.
   * @throws {UntainerError} The VM's error once it no longer answers; `ERR_CONTAINER_EXITED`
   *   unless the state is `running`.
   */
  #assertRunning(what: string): void {
    if (this.#host.vm.dead) throw this.#host.vm.dead;
    if (this.#state !== 'running') {
      throw new UntainerError(
        'ERR_CONTAINER_EXITED',
        `cannot ${what}: container ${this.name} is ${this.#state}`,
      );
    }
  }
}

/**
 * Turn an environment into `KEY=value` words for `env -i`.
 *
 * @param env - Variables and their values.
 * @returns One `KEY=value` string per variable.
 */
function envWords(env: Record<string, string>): string[] {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

/**
 * Describe how a container ended, for error messages.
 *
 * @param status - The exit status, if known.
 * @returns For example `exit code 1` or `signal 9`.
 */
function describe(status: ExitStatus | undefined): string {
  if (!status) return 'unknown status';
  const how = status.exitCode === null ? `signal ${status.signal}` : `exit code ${status.exitCode}`;
  if (status.oomKilled) return `${how}, out of memory`;
  if (status.fetchFailed) return `${how}, could not fetch its image`;
  return status.slimMissing ? `${how}, read what --slim removed` : how;
}
