// The only module that talks to the unkernel package. Everything unkernel-specific stays here,
// so an upstream API change touches one file.
import { createKernel } from "unkernel";
import { UntainerError } from "../core/errors.ts";
import type { LayerSource } from "./layer.ts";

type Kernel = Awaited<ReturnType<typeof createKernel>>;
type KernelOptions = NonNullable<Parameters<typeof createKernel>[0]>;
type Fs = Extract<NonNullable<KernelOptions["mounts"]>[string], { getattr: unknown }>;

/** Network for the guest, passed to unkernel as is (for example `directBackend()`). */
export type VmNet = KernelOptions["net"];

export interface VmOptions {
  memoryMiB: number;
  net?: VmNet;
  /** Files for /run/unc/bin in the guest. */
  bin: Record<string, string | Uint8Array>;
  log?: (message: string) => void;
}

/** What a guest command printed and how it ended. */
export interface VmResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: number | null;
}

/** A program running in the guest on pipes. */
export interface VmProcess {
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Settles when the program ended: its exit code, or the signal number that killed it. */
  readonly ended: Promise<{ exitCode: number | null; signal: number | null }>;
  kill(signal?: string): void;
}

/** A TCP connection to a server on the guest's loopback. */
export interface VmSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): void;
}

/** One unkernel VM, as untainer uses it. Commands always run as root. */
export class Vm {
  readonly #kernel: Kernel;

  private constructor(kernel: Kernel) {
    this.#kernel = kernel;
  }

  /** Boot unkernel's bundled base shell (no distro image) with untainer's guest files. */
  static async boot(options: VmOptions): Promise<Vm> {
    let kernel: Kernel;
    try {
      kernel = await createKernel({
        memoryMiB: options.memoryMiB,
        net: options.net,
        log: options.log ?? (() => {}),
        mounts: { "/run/unc/bin": { fs: options.bin, readOnly: true } },
      });
    } catch (error) {
      throw new UntainerError("ERR_VM", `could not boot the VM: ${(error as Error).message}`, {
        cause: error,
      });
    }
    return new Vm(kernel);
  }

  /** The unkernel instance. Unstable: not covered by semver. */
  get kernel(): Kernel {
    return this.#kernel;
  }

  /** Run a sh script in the guest and return how it went, whatever the exit code. */
  async run(script: string, options: { input?: string | Uint8Array } = {}): Promise<VmResult> {
    const r = await this.#kernel.exec("/bin/sh", ["-c", script], {
      user: "root",
      input: options.input,
    });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal };
  }

  /** Run a sh script and return its stdout; any failure throws ERR_VM with the guest's stderr. */
  async sh(script: string, options: { input?: string | Uint8Array } = {}): Promise<string> {
    const r = await this.run(script, options);
    if (r.exitCode !== 0) {
      const how = r.exitCode === null ? `signal ${r.signal}` : `exit code ${r.exitCode}`;
      throw new UntainerError(
        "ERR_VM",
        `guest command failed (${how}): ${script}\n${r.stderr.trim()}`,
      );
    }
    return r.stdout;
  }

  /** Start a sh script on pipes. */
  async spawn(script: string): Promise<VmProcess> {
    const p = await this.#kernel.spawn("/bin/sh", ["-c", script], { pty: false, user: "root" });
    const ended = p.ended.then((end) =>
      end.type === "exit"
        ? { exitCode: end.code, signal: null }
        : end.type === "signal"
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

  /** Serve `source` as `<path>/<name>` in the guest, read-only, until the returned function is called. */
  async mountFile(path: string, name: string, source: LayerSource): Promise<() => Promise<void>> {
    const file = {
      type: "file" as const,
      mode: 0o444,
      size: source.size,
      uid: 0,
      gid: 0,
      mtimeMs: 0,
    };
    const enoent = () => Object.assign(new Error(`no such file`), { code: "ENOENT" });
    const fs: Fs = {
      getattr: (p) => {
        if (p === "/") return { type: "dir", mode: 0o555, uid: 0, gid: 0, mtimeMs: 0 };
        if (p === `/${name}`) return file;
        throw enoent();
      },
      readdir: () => [{ name, type: "file" }],
      open: (p) => {
        if (p !== `/${name}`) throw enoent();
        return { read: (offset, length) => source.read(offset, length) };
      },
    };
    const mount = await this.#kernel.mount(path, fs, { readOnly: true });
    return async () => {
      if (mount.mounted) await mount.unmount();
    };
  }

  /** Open a TCP connection to the guest's 127.0.0.1:`port`. */
  async connect(port: number): Promise<VmSocket> {
    const socket = await this.#kernel.connect(port);
    return {
      readable: socket.readable,
      writable: socket.writable,
      close: () => void socket.close(),
    };
  }

  /** Send an HTTP request to a server on the guest's loopback (the URL's port picks it). */
  fetch(url: string, init?: RequestInit): Promise<Response> {
    return this.#kernel.fetch(url, init);
  }

  /** Flush the guest and power it off. Falls back to stopping the kernel if it does not go down in time. */
  async shutdown(timeout = 5000): Promise<void> {
    try {
      await this.#kernel.sync({ timeout });
      void this.#kernel.exec("/bin/poweroff", ["-f"], { user: "root" }).catch(() => {});
      const timer = new Promise<"timeout">((resolve) => setTimeout(resolve, timeout, "timeout"));
      if ((await Promise.race([this.#kernel.exited, timer])) === "timeout")
        await this.#kernel.stop();
    } catch {
      await this.#kernel.stop();
    }
  }
}
