// The only module that talks to the unkernel package. Everything unkernel-specific stays here,
// so an upstream API change touches one file.
import {
  createKernel,
  decodeSnapshot,
  encodeSnapshot,
  MemoryFs,
  policyBackend,
  type DiskSpec,
} from 'unkernel';
import { UntainerError } from '../core/errors.ts';
import type { LayerSource } from '../types/layer.ts';
import { ConsoleWatch, guestFailure } from './oom.ts';
import { quote } from './shell.ts';
import type { ToolboxFile } from '../types/toolbox.ts';
import type { PolicyNet } from '../types/net.ts';
import type { GuestCallOptions } from '../types/container.ts';
import type {
  Kernel,
  KernelFs,
  KernelOptions,
  NetBackend,
  VmOptions,
  VmProcess,
  VmSnapshot,
  VmResult,
  VmSocket,
} from '../types/vm.ts';

/** Milliseconds without a heartbeat after which a guest counts as no longer running. */
const BEAT_TIMEOUT = 30_000;

/** Milliseconds a guest command of the runtime's own may take, unless the caller says. */
export const STEP_TIMEOUT = 60_000;

/** Milliseconds a guest command may take to start, unless the caller says (unkernel's default). */
const START_TIMEOUT = 30_000;

/**
 * One unkernel VM, as untainer uses it. Every guest command runs as root, with `oom_score_adj` 0
 * (the guest's terminal server, which starts them, has -1000).
 */
export class Vm {
  readonly #kernel: Kernel;
  /** Whether the kernel runs in a worker (else on the thread that booted it). */
  readonly worker: boolean;
  /** What the guest kernel says on the console about memory running out. */
  readonly console = new ConsoleWatch();
  /** When the guest last wrote its heartbeat (`unc-helper guard --beat`). */
  readonly #beat: { at: number };
  #beatTimer: ReturnType<typeof setInterval> | undefined;
  /** Why the VM no longer answers, once it does not. */
  #dead: UntainerError | undefined;
  readonly #died: Promise<UntainerError>;
  #onDied: (error: UntainerError) => void = () => {};
  /** The calls into the guest in flight: each ends with `dead` once the VM is taken as gone. */
  readonly #calls = new Set<(error: UntainerError) => void>();
  #closing = false;

  /**
   * Wrap a booted kernel and read its console from now on. Use `Vm.boot()`.
   *
   * @param kernel - The unkernel instance.
   * @param beat - Where the heartbeat file records the guest's last write.
   * @param worker - Whether the kernel runs in a worker.
   * @returns The wrapper.
   */
  private constructor(kernel: Kernel, beat: { at: number }, worker: boolean) {
    this.worker = worker;
    this.#kernel = kernel;
    this.#beat = beat;
    this.#died = new Promise((resolve) => {
      this.#onDied = resolve;
    });
    kernel.onOutput((bytes) => this.console.feed(bytes));
    void kernel.exited.then((exit) => {
      if (this.#closing) return;
      this.#die(new UntainerError('ERR_VM', `the VM exited (${JSON.stringify(exit)})`));
    });
  }

  /**
   * Why the VM no longer answers, once a command got no answer, the heartbeat stopped or the
   * kernel exited; undefined while it works.
   *
   * @returns The error every call on the VM now throws.
   */
  get dead(): UntainerError | undefined {
    return this.#dead;
  }

  /**
   * Settles once the VM no longer answers, with why.
   *
   * @returns The error, as `dead` has it.
   */
  get died(): Promise<UntainerError> {
    return this.#died;
  }

  /**
   * Take the VM as gone for good: every later call fails at once with `error`, which says to
   * create a new runtime.
   *
   * @param error - Why: `ERR_OOM` when memory ran out just before, else `ERR_VM`.
   * @returns The error every call now throws.
   */
  #die(error: UntainerError): UntainerError {
    if (this.#dead) return this.#dead;
    clearInterval(this.#beatTimer);
    this.#dead = new UntainerError(
      error.code,
      `${error.message} The VM no longer answers, so this runtime cannot run anything more: ` +
        `create a new one (createRuntime()).`,
      { cause: error },
    );
    this.#onDied(this.#dead);
    for (const end of this.#calls) end(this.#dead);
    this.#calls.clear();
    return this.#dead;
  }

  /**
   * Fail at once on a VM that no longer answers.
   *
   * @returns Nothing.
   * @throws {UntainerError} `dead`, once set.
   */
  #assertAlive(): void {
    if (this.#dead) throw this.#dead;
  }

  /**
   * The error for a guest that did not run, start or answer something: `ERR_OOM` or `ERR_VM` as
   * `guestFailure()` decides; when the guest gave no answer at all (unkernel's `ETIMEDOUT`), the
   * VM is taken as gone (`dead`).
   *
   * @param what - What the guest did not do, for the message.
   * @param error - What unkernel threw.
   * @returns The error to throw.
   */
  #failed(what: string, error: unknown): UntainerError {
    const failure = guestFailure(what, error, this.console, this.#kernel.memoryMiB);
    const silent =
      (error as { code?: string } | null)?.code === 'ETIMEDOUT' ||
      /no terminal server/.test(String((error as Error | null)?.message));
    return silent ? this.#die(failure) : failure;
  }

  /**
   * Watch the guest's heartbeat (written once a second by `unc-helper guard`): without one for
   * 30 s, the VM is taken as gone. A host that was itself held up (this timer late by more than
   * 3 s) gives the guest that time back.
   *
   * @returns Nothing.
   */
  watchBeat(): void {
    let last = Date.now();
    this.#beat.at = last;
    this.#beatTimer = setInterval(() => {
      const now = Date.now();
      if (now - last > 3000) this.#beat.at = Math.max(this.#beat.at, now);
      last = now;
      if (now - this.#beat.at <= BEAT_TIMEOUT) return;
      const oom = this.console.recentOom();
      this.#die(
        new UntainerError(
          oom ? 'ERR_OOM' : 'ERR_VM',
          // the kernel may still run: what stops the heartbeat (a file over 9p, on vsock) also
          // stops every command and exit status, so the VM is as gone for the runtime
          `the guest no longer answers the host: no heartbeat for ${BEAT_TIMEOUT / 1000} s` +
            (oom ? `, after it ran out of memory (${oom}).` : '.'),
        ),
      );
    }, 1000);
    (this.#beatTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Boot unkernel's bundled base shell (BusyBox, no distro image) with untainer's guest files
   * mounted read-only at /run/unc/bin.
   *
   * @param options - Memory, network and the guest files.
   * @returns The running VM.
   * @throws {UntainerError} `ERR_VM` when the kernel cannot boot, `ERR_UNSUPPORTED` for a
   *   network backend object with `worker`.
   */
  static async boot(options: VmOptions): Promise<Vm> {
    let kernel: Kernel;
    const beat = { at: Date.now() };
    // in a worker unless told otherwise; a network that lives on this thread (a policy, a backend
    // object) keeps the VM here unless a worker was asked for, which is then refused
    const worker = options.worker ?? !Vm.#onThisThread(options.net);
    const net = await Vm.#network(options.net, worker);
    try {
      kernel = await createKernel({
        memoryMiB: options.memoryMiB,
        worker,
        net,
        log: options.log ?? (() => {}),
        ...(options.disks?.length ? { disks: options.disks as DiskSpec[] } : {}),
        mounts: {
          '/run/unc/bin': { fs: options.bin, readOnly: true },
          '/run/unc/beat': { fs: beatFs(beat) },
          ...Object.fromEntries(
            Object.entries(options.restore?.mounts ?? {}).map(([path, fs]) => [
              path,
              { fs, readOnly: true },
            ]),
          ),
        },
        ...(options.restore ? { restore: decodeSnapshot(options.restore.snapshot) } : {}),
      });
    } catch (error) {
      throw new UntainerError('ERR_VM', `could not boot the VM: ${(error as Error).message}`, {
        cause: error,
      });
    }
    return new Vm(kernel, beat, worker);
  }

  /**
   * The unkernel instance itself, for what untainer does not cover. Not covered by semver: it
   * changes with unkernel.
   *
   * @returns The kernel handle from `createKernel()`.
   */
  get kernel(): Kernel {
    return this.#kernel;
  }

  /**
   * Run a sh script in the guest and report how it went, whatever the exit code. The call ends
   * by its deadline whatever the guest does: at `timeout`, on `signal`, or once the VM is taken
   * as gone (each also kills the guest program, when the guest still answers).
   *
   * @param script - Shell code for `/bin/sh -c`.
   * @param options - `input`: bytes for stdin, then end of file; `timeout`: milliseconds for the
   *   whole command, `STEP_TIMEOUT` by default, 0 for none; `signal`: aborts it; `once`: no kill
   *   of the command's session when it fails (for the kill itself); `hint`: what the timeout's
   *   error says about changing it.
   * @returns The output and the exit code or signal.
   * @throws {UntainerError} `ERR_TIMEOUT` at the timeout (the VM is not taken as gone for it),
   *   `ERR_VM` when the guest does not run it (its terminal server does not answer, the VM is
   *   gone), `ERR_OOM` when the console says memory ran out just before; the signal's reason
   *   when it aborts.
   */
  async run(
    script: string,
    options: GuestCallOptions & { input?: string | Uint8Array; once?: boolean; hint?: string } = {},
  ): Promise<VmResult> {
    this.#assertAlive();
    options.signal?.throwIfAborted();
    const stop = new AbortController();
    let leader: number | undefined;
    // spawn, not exec: its pid leads the session of everything the command starts, which a
    // timeout or an abort then kills as a whole
    const call = (async (): Promise<VmResult> => {
      await this.console.gate();
      if (stop.signal.aborted) throw stop.signal.reason;
      const p = await this.#kernel.spawn('/bin/sh', ['-c', `${RESET_ADJ}${script}`], {
        pty: false,
        user: 'root',
        signal: stop.signal,
      });
      leader = p.pid;
      const writer = p.stdin.getWriter();
      const input = (async () => {
        if (options.input !== undefined && options.input.length > 0) {
          await writer.write(options.input);
        }
        await writer.close();
      })().catch(() => {});
      const budget = { left: MAX_OUTPUT };
      const [stdout, stderr, end] = await Promise.all([
        readText(p.stdout, budget),
        readText(p.stderr, budget),
        p.ended,
        input,
      ]);
      if (budget.left < 0) {
        throw new UntainerError(
          'ERR_VM',
          `the command printed more than ${MAX_OUTPUT >> 20} MiB; use spawn() for large output`,
        );
      }
      return {
        stdout,
        stderr,
        exitCode: end.type === 'exit' ? end.code : null,
        signal: end.type === 'signal' ? end.signal : null,
      };
    })();
    try {
      return await this.#bounded(call, 'run a command', {
        timeout: options.timeout ?? STEP_TIMEOUT,
        signal: options.signal,
        stop,
        hint: options.hint,
      });
    } catch (error) {
      if (leader !== undefined && !options.once) this.#signalSession(leader, 'KILL');
      throw error;
    }
  }

  /**
   * Send a signal to every process of a guest session (a command and all it started, also those
   * in a container's namespaces), best effort: a guest that does not answer gets nothing.
   *
   * @param leader - The session leader's pid, which is also its process group.
   * @param signal - The signal's name, such as `KILL` or `TERM`.
   * @returns Nothing; it runs in the background.
   */
  #signalSession(leader: number, signal: string): void {
    if (this.#dead || this.#closing) return;
    const name = signal.replace(/^SIG/, '');
    if (!/^[A-Z0-9]+$/.test(name)) return;
    // once: a kill that is not answered in time is not killed in turn
    void this.run(`/bin/kill -${name} -- -${leader} 2> /dev/null`, {
      timeout: 10_000,
      once: true,
    }).catch(() => {});
  }

  /**
   * Settle with `call`, or first: with `ERR_TIMEOUT` at `timeout` (which does not take the VM as
   * gone), with the signal's reason when it aborts, with `dead` once the VM is taken as gone. Whichever comes first, `stop` is
   * aborted, so that unkernel kills the guest program and lets go of the call.
   *
   * @param call - What unkernel returned for the call.
   * @param what - What the guest was asked to do, for the messages.
   * @param bounds - The timeout (0: none), the caller's signal, the controller unkernel got, and
   *   what to say after a timeout about changing it.
   * @returns What `call` resolved to.
   * @throws {UntainerError} As described, or what `#failed()` makes of unkernel's error.
   */
  async #bounded<T>(
    call: Promise<T>,
    what: string,
    bounds: { timeout: number; signal?: AbortSignal; stop: AbortController; hint?: string },
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let onDead: ((error: UntainerError) => void) | undefined;
    const ends: Promise<never>[] = [
      new Promise<never>((_, reject) => {
        onDead = reject;
        this.#calls.add(reject);
        if (bounds.timeout > 0) {
          timer = setTimeout(
            () =>
              reject(
                new UntainerError(
                  'ERR_TIMEOUT',
                  `the guest did not ${what} within ${bounds.timeout} ms, its timeout; it was ` +
                    `killed.${bounds.hint ? ` ${bounds.hint}` : ''}`,
                ),
              ),
            bounds.timeout,
          );
        }
        if (bounds.signal) {
          onAbort = () => reject(bounds.signal!.reason);
          bounds.signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ];
    const settled = call.catch((error: unknown) => {
      throw this.#failed(what, error);
    });
    try {
      return await Promise.race([settled, ...ends]);
    } finally {
      clearTimeout(timer);
      if (onDead) this.#calls.delete(onDead);
      if (onAbort) bounds.signal?.removeEventListener('abort', onAbort);
      // the call lost the race, or settled: either way unkernel may let go of it now
      bounds.stop.abort();
      settled.catch(() => {});
    }
  }

  /**
   * Run a sh script in the guest that is expected to succeed.
   *
   * @param script - Shell code for `/bin/sh -c`.
   * @param options - As for `run()`.
   * @returns What the script printed to stdout.
   * @throws {UntainerError} `ERR_VM` with the guest's stderr when the script fails, and what
   *   `run()` throws.
   */
  async sh(
    script: string,
    options: GuestCallOptions & { input?: string | Uint8Array } = {},
  ): Promise<string> {
    const r = await this.run(script, options);
    if (r.exitCode !== 0) {
      const how = r.exitCode === null ? `signal ${r.signal}` : `exit code ${r.exitCode}`;
      throw new UntainerError(
        'ERR_VM',
        `guest command failed (${how}): ${script}\n${r.stderr.trim()}`,
      );
    }
    return r.stdout;
  }

  /**
   * Start a sh script on pipes and return at once. Read both stdout and stderr: the guest
   * program blocks once nobody reads its output.
   *
   * @param script - Shell code for `/bin/sh -c`.
   * @param options - `timeout`: milliseconds for the program to start, 30 s by default;
   *   `signal`: aborts the start, and kills the program (SIGKILL) once it runs.
   * @returns The running process.
   * @throws {UntainerError} `ERR_TIMEOUT` when it does not start in time, `ERR_VM` when the guest
   *   does not start it, `ERR_OOM` when the console says memory ran out just before; the
   *   signal's reason when it aborts first.
   */
  async spawn(script: string, options: GuestCallOptions = {}): Promise<VmProcess> {
    this.#assertAlive();
    options.signal?.throwIfAborted();
    const timeout = options.timeout ?? START_TIMEOUT;
    const stop = new AbortController();
    const started = this.console.gate().then(() =>
      this.#kernel.spawn('/bin/sh', ['-c', `${RESET_ADJ}${script}`], {
        pty: false,
        user: 'root',
        signal: stop.signal,
        // unkernel's own limit, a little after ours, so that ours is the one that answers
        ...(timeout > 0 ? { timeout: timeout + 1000 } : {}),
      }),
    );
    let p: Awaited<typeof started>;
    try {
      p = await this.#bounded(started, 'start a command', {
        timeout,
        signal: options.signal,
        stop,
      });
    } catch (error) {
      // a start that lost the race may still come through: end that program
      void started
        .then((late) => {
          late.kill('KILL');
          this.#signalSession(late.pid, 'KILL');
        })
        .catch(() => {});
      throw error;
    }
    /**
     * Signal the program and everything it started (its session): unkernel signals the program
     * alone, and a command in a container is a child of `nsenter`, which would leave it running.
     *
     * @param signal - The signal's name; SIGTERM by default.
     * @returns Nothing.
     */
    const signalAll = (signal = 'TERM') => {
      p.kill(signal);
      this.#signalSession(p.pid, signal);
    };
    if (options.signal) {
      /**
       * Kill the program when the caller's signal aborts.
       *
       * @returns Nothing.
       */
      const kill = () => signalAll('KILL');
      options.signal.addEventListener('abort', kill, { once: true });
      void p.ended.finally(() => options.signal!.removeEventListener('abort', kill));
    }
    const ended = p.ended.then((end) =>
      end.type === 'exit'
        ? { exitCode: end.code, signal: null }
        : end.type === 'signal'
          ? { exitCode: null, signal: end.signal }
          : { exitCode: null, signal: null },
    );
    return {
      stdin: p.stdin,
      stdout: p.stdout,
      stderr: p.stderr,
      ended,
      kill: (signal) => signalAll(signal),
    };
  }

  /**
   * Serve one read-only file in the guest at `<path>/<name>`, backed by `source`. The guest reads
   * it over 9p, so the bytes are fetched from `source` only when the guest asks for them.
   *
   * @param path - Guest directory to mount at.
   * @param name - File name inside it.
   * @param source - Where the file's bytes come from.
   * @returns A function that unmounts the file again and closes `source`.
   */
  async mountFile(path: string, name: string, source: LayerSource): Promise<() => Promise<void>> {
    const mount = await this.#kernel.mount(path, fileFs(name, source), { readOnly: true });
    return async () => {
      if (mount.mounted) await mount.unmount();
      await source.close?.();
    };
  }

  /**
   * Serve a read-only tree of files and symlinks in the guest at `path`, from memory.
   *
   * @param path - Guest directory to mount at.
   * @param files - Files (with content and mode) and symlinks, by path relative to `path`.
   * @returns A function that unmounts the tree again.
   */
  async mountTree(path: string, files: readonly ToolboxFile[]): Promise<() => Promise<void>> {
    const fs = new MemoryFs();
    for (const f of files) {
      if (f.type === 'symlink') fs.writeLink(`/${f.path}`, f.target ?? '');
      else fs.writeFile(`/${f.path}`, f.data ?? new Uint8Array(0), { mode: f.mode });
    }
    const mount = await this.#kernel.mount(path, fs, { readOnly: true });
    return async () => {
      if (mount.mounted) await mount.unmount();
    };
  }

  /**
   * Serve a file system in the guest at `path`: the host answers the guest's reads and writes.
   *
   * @param path - Guest directory to mount at.
   * @param fs - The file system.
   * @param readOnly - Refuse the guest's writes.
   * @returns A function that unmounts it again.
   */
  async mountFs(path: string, fs: KernelFs, readOnly: boolean): Promise<() => Promise<void>> {
    const mount = await this.#kernel.mount(path, fs, { readOnly });
    return async () => {
      if (mount.mounted) await mount.unmount();
    };
  }

  /**
   * An empty file system in this process's memory.
   *
   * @returns It.
   */
  static memoryFs(): KernelFs {
    return new MemoryFs();
  }

  /**
   * A browser's persistent disk: unkernel's data disk in the origin's IndexedDB, made from the
   * ext4 template the kernel carries on first use. The guest mounts it at /data.
   *
   * @param name - The disk's name.
   * @returns The disk spec for `boot()`.
   */
  static browserDisk(name: string): unknown {
    return { kind: 'data', template: 'bundled', name: `untainer-${name}` } satisfies DiskSpec;
  }

  /**
   * A disk file (Node only): the spec for `boot()`, and when the file does not exist, the file,
   * made from the ext4 template the kernel carries (sparse: a few KiB on the host's disk).
   *
   * @param path - The file.
   * @param exists - Whether it exists already.
   * @returns The disk spec for `boot()`.
   */
  static async fileDisk(path: string, exists: boolean): Promise<unknown> {
    if (!exists) {
      const entry = 'unkernel/node';
      const unkernel = (await import(/* @vite-ignore */ entry)) as {
        bundledKernelUrl: URL;
        loadKernelModule(src: URL): Promise<WebAssembly.Module>;
        bundledBoot(module: WebAssembly.Module): { datadisk?: Uint8Array };
        createImageFromKwsparse(path: string, bytes: Uint8Array): Promise<unknown>;
      };
      const module = await unkernel.loadKernelModule(unkernel.bundledKernelUrl);
      const template = unkernel.bundledBoot(module).datadisk;
      if (!template) throw new UntainerError('ERR_VM', 'the kernel carries no data disk template');
      await unkernel.createImageFromKwsparse(path, template);
    }
    return { kind: 'file', path } satisfies DiskSpec;
  }

  /**
   * Whether a network has to stay on this thread: a `policyBackend()` network or a backend
   * object, which unkernel cannot hand to a worker (it takes only specs there).
   *
   * @param net - The network as `createRuntime()` got it.
   * @returns True for those.
   */
  static #onThisThread(net: VmOptions['net']): boolean {
    const kind = (net as { kind?: unknown } | undefined)?.kind;
    return net !== undefined && kind !== 'net';
  }

  /**
   * The network for `createKernel()`: as given, except a `policyBackend()` network, built here
   * (unkernel's `policyBackend` over the inner backend, made from its spec when it is unkernel's
   * direct one). Nothing is sniffed: the policy gets the address the guest connects to at once,
   * and a refusal reaches the guest as a refused connection.
   *
   * @param net - The network as `createRuntime()` got it.
   * @param worker - Whether the VM runs in a worker.
   * @returns What unkernel takes.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for a policy or a backend object with `worker`
   *   asked for: they live on this thread, and a VM in a worker cannot reach them.
   */
  static async #network(
    net: VmOptions['net'],
    worker: boolean | undefined,
  ): Promise<KernelOptions['net']> {
    const given = net as { kind?: unknown; inner?: unknown } | undefined;
    if (!given) return undefined;
    if (worker && given.kind !== 'net') {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        'worker: true was asked for, but a network policy (policyBackend()) or a network backend ' +
          'object runs on this thread, and unkernel cannot hand it to a VM in a worker. Leave ' +
          '`worker` out (the runtime then runs the VM on this thread) or set worker: false; or ' +
          'give a network spec, such as directBackend() without a policy, which works in a worker',
      );
    }
    if (given.kind !== 'untainer-policy') return net as KernelOptions['net'];
    const { inner, policy } = net as unknown as PolicyNet;
    const spec = inner as { kind?: unknown };
    let backend = inner as NetBackend;
    if (spec.kind === 'net') {
      const entry = 'unkernel/node';
      const { directBackend } = (await import(/* @vite-ignore */ entry)) as {
        directBackend: () => NetBackend;
      };
      backend = directBackend();
    }
    return policyBackend(backend, (info) => policy(info), { sniff: {} });
  }

  /**
   * A directory of the host as a file system (Node only): unkernel's `nodeFs`, loaded when asked
   * for, so that a browser never loads it.
   *
   * @param dir - The directory.
   * @returns Its file system.
   */
  static async hostDirFs(dir: string): Promise<KernelFs> {
    const entry = 'unkernel/node';
    const { nodeFs } = (await import(/* @vite-ignore */ entry)) as {
      nodeFs: (dir: string) => KernelFs;
    };
    return nodeFs(dir);
  }

  /**
   * Open a TCP connection to the guest's 127.0.0.1. It goes over vsock, so the guest needs no
   * network.
   *
   * @param port - The guest port.
   * @param options - unkernel's `timeout` (30 s by default) and `signal`, for connecting.
   * @returns The connection.
   * @throws {Error} unkernel's `PtyError` `ECONNREFUSED` when nothing listens on the port;
   *   `ERR_OOM` when the guest does not answer right after it ran out of memory.
   */
  async connect(
    port: number,
    options: { timeout?: number; signal?: AbortSignal } = {},
  ): Promise<VmSocket> {
    this.#assertAlive();
    const socket = await this.#kernel.connect(port, options).catch((error: unknown) => {
      throw this.#unanswered('accept a connection', error);
    });
    return {
      readable: socket.readable,
      writable: socket.writable,
      close: () => void socket.close(),
    };
  }

  /**
   * Send an HTTP request to a server on the guest's loopback. The URL's port picks the server;
   * its host name only goes into the Host header.
   *
   * @param url - An absolute http URL.
   * @param init - As for `fetch()`.
   * @returns The response, with a streaming body.
   * @throws {Error} unkernel's `PtyError` `ECONNREFUSED` when nothing listens on the port;
   *   `ERR_OOM` when the guest does not answer right after it ran out of memory.
   */
  fetch(url: string, init?: RequestInit): Promise<Response> {
    if (this.#dead) return Promise.reject(this.#dead);
    return this.#kernel.fetch(url, init).catch((error: unknown) => {
      throw this.#unanswered('answer a request', error);
    });
  }

  /**
   * What to throw for a connection or request to the guest that failed: unkernel's error as it
   * is when nothing listens on the port (`ECONNREFUSED`, which a probe expects), or when memory did
   * not run out just before; else `ERR_OOM`.
   *
   * @param what - What the guest did not do, for the message.
   * @param error - What unkernel threw.
   * @returns The error to throw.
   */
  #unanswered(what: string, error: unknown): unknown {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ECONNREFUSED') return error;
    if (code === 'ETIMEDOUT' || this.console.recentOom()) return this.#failed(what, error);
    return error;
  }

  /**
   * Save the whole VM, with what runs in it, and stop it: a warm start resumes it
   * (`VmOptions.restore`). The guest's file cache is dropped first, so it is not saved. In a
   * worker the snapshot is taken with `commit`, the only way a worker keeps host file systems in
   * one. The runtime is done with this VM afterwards.
   *
   * @returns The encoded snapshot, the kernel build and whether its memory is 64-bit.
   * @throws {UntainerError} `ERR_VM` when the kernel cannot save itself.
   */
  async snapshot(): Promise<VmSnapshot> {
    this.#assertAlive();
    this.#closing = true;
    clearInterval(this.#beatTimer);
    try {
      const saved = await this.#kernel.snapshot(
        this.worker ? { commit: () => {}, dropCaches: true } : { stop: true, dropCaches: true },
      );
      return {
        bytes: encodeSnapshot(saved),
        fingerprint: saved.fingerprint,
        memory64: saved.memory64,
      };
    } catch (error) {
      throw new UntainerError('ERR_VM', `could not save the VM: ${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      await this.#kernel.stop().catch(() => {});
    }
  }

  /**
   * The main process of a container started with `unc startlog`, as the host sees it from here:
   * its output read from the guest's files from their start, and its end from its exit file.
   * Works the same before and after a restore, which resets the sessions a plain `spawn()` uses.
   *
   * @param id - The container's id.
   * @returns The process: its streams, its end; `kill()` signals the container's PID 1.
   * @throws {UntainerError} What `spawn()` throws when the guest does not start the readers.
   */
  async logged(id: string): Promise<VmProcess> {
    const unc = '/bin/sh /run/unc/bin/unc';
    const out = await this.spawn(`exec ${unc} follow ${quote(id)} out`);
    const err = await this.spawn(`exec ${unc} follow ${quote(id)} err`);
    for (const p of [out, err]) void p.stdin.close().catch(() => {});
    const ended = this.run(`${unc} waitexit ${quote(id)}`, { timeout: 0 }).then((r) => {
      out.kill('KILL');
      err.kill('KILL');
      const code = Number(r.stdout.trim());
      if (!Number.isInteger(code)) throw new UntainerError('ERR_VM', `no exit status for ${id}`);
      // a shell reports a program killed by a signal as 128 + its number
      return code > 128 ? { exitCode: code, signal: code - 128 } : { exitCode: code, signal: null };
    });
    ended.catch(() => {
      out.kill('KILL');
      err.kill('KILL');
    });
    return {
      stdin: new WritableStream(),
      stdout: out.stdout,
      stderr: err.stdout,
      ended,
      kill: (signal = 'TERM') => {
        void this.run(`${unc} kill ${quote(id)} ${quote(signal)}`).catch(() => {});
      },
    };
  }

  /**
   * Flush the guest's file systems and power it off. A guest that does not go down within
   * `timeout` is stopped hard; so is one whose flush fails.
   *
   * @param timeout - Milliseconds to wait for the flush and for the power-off.
   * @returns A promise that settles once the kernel has exited.
   */
  async shutdown(timeout = 5000): Promise<void> {
    this.#closing = true;
    clearInterval(this.#beatTimer);
    if (this.#dead) {
      await this.#kernel.stop();
      return;
    }
    try {
      await this.#kernel.sync({ timeout });
      void this.#kernel.exec('/bin/poweroff', ['-f'], { user: 'root' }).catch(() => {});
      // the timer must not outlive the kernel: an armed timer keeps the host process alive
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(resolve, timeout, 'timeout');
      });
      const first = await Promise.race([this.#kernel.exited, late]);
      clearTimeout(timer);
      if (first === 'timeout') await this.#kernel.stop();
    } catch {
      await this.#kernel.stop();
    }
  }
}

/** Shell code before every guest command: commands start at oom_score_adj 0, not kwtty's -1000. */
const RESET_ADJ = 'echo 0 > /proc/self/oom_score_adj; ';

/**
 * A read-only file system of one file, `name`, read from `source`: how a layer file is served to
 * the guest (`Vm.mountFile()`, and a restore's mounts).
 *
 * @param name - The file's name.
 * @param source - Its bytes.
 * @returns The file system.
 */
export function fileFs(name: string, source: LayerSource): KernelFs {
  const file = {
    type: 'file' as const,
    mode: 0o444,
    size: source.size,
    uid: 0,
    gid: 0,
    mtimeMs: 0,
  };
  return {
    getattr: (p) => {
      if (p === '/') return { type: 'dir', mode: 0o555, uid: 0, gid: 0, mtimeMs: 0 };
      if (p === `/${name}`) return file;
      throw noSuchFile();
    },
    readdir: () => [{ name, type: 'file' }],
    open: (p) => {
      if (p !== `/${name}`) throw noSuchFile();
      return { read: (offset, length) => source.read(offset, length) };
    },
  };
}

/**
 * The file system at /run/unc/beat: one file, `beat`, whose every write records the time.
 *
 * @param beat - Where to record it.
 * @returns The file system.
 */
function beatFs(beat: { at: number }): KernelFs {
  return {
    getattr: (p) => {
      if (p === '/') return { type: 'dir', mode: 0o755, uid: 0, gid: 0, mtimeMs: 0 };
      if (p === '/beat') return { type: 'file', mode: 0o600, size: 0, uid: 0, gid: 0, mtimeMs: 0 };
      throw noSuchFile();
    },
    readdir: () => [{ name: 'beat', type: 'file' }],
    open: (p) => {
      if (p !== '/beat') throw noSuchFile();
      return {
        read: () => new Uint8Array(0),
        write: (_offset, data) => {
          beat.at = Date.now();
          return data.length;
        },
      };
    },
  };
}

/**
 * The error a file system handler throws for a path that does not exist; unkernel answers the
 * guest with ENOENT for it.
 *
 * @returns An error with `code: 'ENOENT'`.
 */
function noSuchFile(): Error {
  return Object.assign(new Error('no such file'), { code: 'ENOENT' });
}

/** Bytes of stdout and stderr together that `run()` collects, at most. */
const MAX_OUTPUT = 64 << 20;

/**
 * All of a guest stream, as UTF-8 text, within a budget of bytes shared with the other stream:
 * past it the rest is read and dropped, and `budget.left` goes below 0.
 *
 * @param stream - The stream.
 * @param budget - Bytes left to keep.
 * @returns Its text, up to the budget.
 */
async function readText(
  stream: ReadableStream<Uint8Array>,
  budget: { left: number },
): Promise<string> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    budget.left -= value.length;
    if (budget.left >= 0) text += decoder.decode(value, { stream: true });
  }
}
