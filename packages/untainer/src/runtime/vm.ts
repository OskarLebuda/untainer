// The only module that talks to the unkernel package. Everything unkernel-specific stays here,
// so an upstream API change touches one file.
import { createKernel, MemoryFs, type DiskSpec } from 'unkernel';
import { UntainerError } from '../core/errors.ts';
import type { LayerSource } from '../types/layer.ts';
import { ConsoleWatch, guestFailure } from './oom.ts';
import type { ToolboxFile } from '../types/toolbox.ts';
import type { Kernel, KernelFs, VmOptions, VmProcess, VmResult, VmSocket } from '../types/vm.ts';

/** Milliseconds without a heartbeat after which a guest counts as no longer running. */
const BEAT_TIMEOUT = 30_000;

/**
 * One unkernel VM, as untainer uses it. Every guest command runs as root, with `oom_score_adj` 0
 * (the guest's terminal server, which starts them, has -1000).
 */
export class Vm {
  readonly #kernel: Kernel;
  /** What the guest kernel says on the console about memory running out. */
  readonly console = new ConsoleWatch();
  /** When the guest last wrote its heartbeat (`unc-helper guard --beat`). */
  readonly #beat: { at: number };
  #beatTimer: ReturnType<typeof setInterval> | undefined;
  /** Why the VM no longer answers, once it does not. */
  #dead: UntainerError | undefined;
  readonly #died: Promise<UntainerError>;
  #onDied: (error: UntainerError) => void = () => {};
  #closing = false;

  /**
   * Wrap a booted kernel and read its console from now on. Use `Vm.boot()`.
   *
   * @param kernel - The unkernel instance.
   * @param beat - Where the heartbeat file records the guest's last write.
   * @returns The wrapper.
   */
  private constructor(kernel: Kernel, beat: { at: number }) {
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
          `the guest stopped running: no heartbeat for ${BEAT_TIMEOUT / 1000} s` +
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
   * @throws {UntainerError} `ERR_VM` when the kernel cannot boot.
   */
  static async boot(options: VmOptions): Promise<Vm> {
    let kernel: Kernel;
    const beat = { at: Date.now() };
    try {
      kernel = await createKernel({
        memoryMiB: options.memoryMiB,
        worker: options.worker,
        net: options.net,
        log: options.log ?? (() => {}),
        ...(options.disks?.length ? { disks: options.disks as DiskSpec[] } : {}),
        mounts: {
          '/run/unc/bin': { fs: options.bin, readOnly: true },
          '/run/unc/beat': { fs: beatFs(beat) },
        },
      });
    } catch (error) {
      throw new UntainerError('ERR_VM', `could not boot the VM: ${(error as Error).message}`, {
        cause: error,
      });
    }
    return new Vm(kernel, beat);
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
   * Run a sh script in the guest and report how it went, whatever the exit code.
   *
   * @param script - Shell code for `/bin/sh -c`.
   * @param options - `input`: bytes for stdin, then end of file.
   * @returns The output and the exit code or signal.
   * @throws {UntainerError} `ERR_VM` when the guest does not run it (its terminal server does not
   *   answer, the VM is gone), `ERR_OOM` when the console says memory ran out just before.
   */
  async run(script: string, options: { input?: string | Uint8Array } = {}): Promise<VmResult> {
    this.#assertAlive();
    try {
      const r = await this.#kernel.exec('/bin/sh', ['-c', `${RESET_ADJ}${script}`], {
        user: 'root',
        input: options.input,
      });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal };
    } catch (error) {
      throw this.#failed('run a command', error);
    }
  }

  /**
   * Run a sh script in the guest that is expected to succeed.
   *
   * @param script - Shell code for `/bin/sh -c`.
   * @param options - `input`: bytes for stdin, then end of file.
   * @returns What the script printed to stdout.
   * @throws {UntainerError} `ERR_VM` with the guest's stderr when the script fails.
   */
  async sh(script: string, options: { input?: string | Uint8Array } = {}): Promise<string> {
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
   * @returns The running process.
   * @throws {UntainerError} `ERR_VM` when the guest does not start it, `ERR_OOM` when the console
   *   says memory ran out just before.
   */
  async spawn(script: string): Promise<VmProcess> {
    this.#assertAlive();
    const p = await this.#kernel
      .spawn('/bin/sh', ['-c', `${RESET_ADJ}${script}`], { pty: false, user: 'root' })
      .catch((error: unknown) => {
        throw this.#failed('start a command', error);
      });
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
      kill: (signal) => p.kill(signal),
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
    const file = {
      type: 'file' as const,
      mode: 0o444,
      size: source.size,
      uid: 0,
      gid: 0,
      mtimeMs: 0,
    };
    const fs: KernelFs = {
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
    const mount = await this.#kernel.mount(path, fs, { readOnly: true });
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
   * @returns The connection.
   * @throws {Error} unkernel's `PtyError` `ECONNREFUSED` when nothing listens on the port;
   *   `ERR_OOM` when the guest does not answer right after it ran out of memory.
   */
  async connect(port: number): Promise<VmSocket> {
    this.#assertAlive();
    const socket = await this.#kernel.connect(port).catch((error: unknown) => {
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
