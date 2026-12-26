import type { PolicyNet } from './net.ts';
import type { createKernel, NetBackend as UnkernelNetBackend } from 'unkernel';

/** An unkernel instance as `createKernel()` returns it. */
export type Kernel = Awaited<ReturnType<typeof createKernel>>;

/** The options `createKernel()` takes. */
export type KernelOptions = NonNullable<Parameters<typeof createKernel>[0]>;

/** unkernel's file system interface for host mounts. */
export type KernelFs = Extract<NonNullable<KernelOptions['mounts']>[string], { getattr: unknown }>;

/** A network backend: what makes the guest's connections (for example `directBackend()`). */
export type NetBackend = UnkernelNetBackend;

/**
 * Network for the guest: unkernel's (a spec such as `directBackend()`'s, or a backend object),
 * or `policyBackend()`'s, which the VM builds at boot.
 */
export type VmNet = KernelOptions['net'] | PolicyNet;

/** A guest kernel: its URL (on Node also a path), its bytes, a Response, or a compiled module. */
export type VmKernel = NonNullable<KernelOptions['kernel']>;

/** How to boot the VM. */
export interface VmOptions {
  /** The kernel to boot. Default: the one in the unkernel package. */
  kernel?: VmKernel;
  memoryMiB: number;
  /**
   * Run the kernel in a worker (a Web Worker or a worker thread) instead of on this thread.
   * Default: in a worker, unless the network has to stay on this thread.
   */
  worker?: boolean;
  net?: VmNet;
  /** Files for /run/unc/bin in the guest. */
  bin: Record<string, string | Uint8Array>;
  log?: (message: string) => void;
  /** Disks to attach (unkernel disk specs, kept opaque): the first is mounted at /data. */
  disks?: unknown[];
  /**
   * Resume a saved VM instead of booting one: the snapshot as `Vm.snapshot()` encoded it, and the
   * host file systems it had mounted besides /run/unc/bin and /run/unc/beat, by guest path (each
   * read-only). `memoryMiB` and `disks` are then the snapshot's.
   */
  restore?: { snapshot: Uint8Array; mounts: Record<string, KernelFs> };
}

/** A VM saved by `Vm.snapshot()`. */
export interface VmSnapshot {
  /** unkernel's encoded snapshot, uncompressed. */
  bytes: Uint8Array;
  /** The kernel build it was made with. */
  fingerprint: string;
  /** Whether the kernel ran with 64-bit memory. */
  memory64: boolean;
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
