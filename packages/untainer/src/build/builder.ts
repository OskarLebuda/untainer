import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UntainerError } from '../core/errors.ts';
import { BUILD_SCRIPT } from '../guest/build.ts';
import { Vm } from '../runtime/vm.ts';
import type { BuilderOptions, RootAttributes } from '../types/build.ts';
import { fileSource } from './files.ts';
import { readTar } from './tar.ts';
import { toolboxFiles } from './toolbox.ts';

/** The root of an image whose layers do not say otherwise: Docker's defaults. */
export const DEFAULT_ROOT: RootAttributes = { uid: 0, gid: 0, mode: 0o755, mtime: 0 };

/** Milliseconds a build step in the VM may take: mkfs.erofs of a large image takes minutes. */
const BUILD_STEP_TIMEOUT = 30 * 60_000;
/** The options of every long build step. */
const LONG = { timeout: BUILD_STEP_TIMEOUT };

/**
 * A VM that turns layer tars into one erofs image. It boots unkernel's base shell with the build
 * toolbox mounted over 9p, so it needs no distro image and no network.
 *
 * @example
 * const builder = await Builder.start({ cacheDir });
 * await builder.image(tarPaths, await rootAttributes(tarPaths), 'out.erofs');
 * await builder.close();
 */
export class Builder {
  readonly #vm: Vm;

  /**
   * Wrap a prepared VM. Use `Builder.start()`.
   *
   * @param vm - The VM with the toolbox mounted.
   * @returns The builder.
   */
  private constructor(vm: Vm) {
    this.#vm = vm;
  }

  /**
   * Get the toolbox and boot the builder VM.
   *
   * @param options - Cache directory, toolbox mirrors, memory, logging.
   * @returns The builder.
   * @throws {UntainerError} `ERR_DIGEST` or `ERR_REGISTRY` from the toolbox, `ERR_VM` when the VM
   *   cannot boot.
   */
  static async start(options: BuilderOptions): Promise<Builder> {
    const files = await toolboxFiles({
      cacheDir: options.cacheDir,
      mirrors: options.toolboxMirrors,
    });
    const vm = await Vm.boot({
      memoryMiB: options.memoryMiB ?? 3072,
      log: options.log,
      bin: { build: BUILD_SCRIPT },
    });
    await vm.mountTree('/run/unc/toolbox', files);
    return new Builder(vm);
  }

  /**
   * Build one erofs image from layer tars and write it to `out` on the host. Deterministic: the
   * same tars and root give the same bytes.
   *
   * @param tars - Paths of the uncompressed layer tars, bottom layer first.
   * @param root - Owner, mode and mtime for the image's root directory.
   * @param out - Where to write the image.
   * @param chunkSize - Write every file chunk-based, with chunks of this many bytes (a power of
   *   two, at least the block size), so that `layoutByReads()` can move its blocks; else flat.
   * @returns A promise that settles once `out` is complete.
   * @throws {UntainerError} `ERR_VM` when a guest step fails (its stderr is in the message).
   */
  async image(
    tars: readonly string[],
    root: RootAttributes,
    out: string,
    chunkSize?: number,
  ): Promise<void> {
    const unmounts: Array<() => Promise<void>> = [];
    try {
      for (const [i, tar] of tars.entries()) {
        unmounts.push(
          await this.#vm.mountFile(`/run/unc/tars/${i}`, 'layer.tar', await fileSource(tar)),
        );
      }
      const args = [tars.length, root.uid, root.gid, root.mode.toString(8), Math.floor(root.mtime)];
      if (chunkSize) args.push(chunkSize);
      await this.#vm.sh(`/bin/sh /run/unc/bin/build image ${args.join(' ')}`, LONG);
      await this.#copyOut(out);
    } finally {
      await this.#vm.run('/bin/sh /run/unc/bin/build cleanup');
      for (const unmount of unmounts) await unmount();
    }
  }

  /**
   * Build the erofs image of one tar as it is, its AUFS whiteouts (`.wh.<name>`) turned into
   * overlayfs ones: a layer that goes over a base (`rebaseEntries()`). Deterministic.
   *
   * @param tar - Path of the tar.
   * @param out - Where to write the image.
   * @param chunkSize - Chunk-based with chunks of this many bytes, as for `image()`; else flat.
   * @returns A promise that settles once `out` is complete.
   * @throws {UntainerError} `ERR_VM` when a guest step fails.
   */
  async layer(tar: string, out: string, chunkSize?: number): Promise<void> {
    const unmount = await this.#vm.mountFile('/run/unc/tars/0', 'layer.tar', await fileSource(tar));
    try {
      await this.#vm.sh(`/bin/sh /run/unc/bin/build layer ${chunkSize ?? ''}`, LONG);
      await this.#copyOut(out);
    } finally {
      await this.#vm.run('/bin/sh /run/unc/bin/build cleanup');
      await unmount();
    }
  }

  /**
   * Check an erofs image with `fsck.erofs --extract`, independently of the code that wrote it:
   * the superblock's checksum, every inode, and every file's data read through its layout.
   *
   * @param image - Path of the image on the host.
   * @returns A promise that settles once the image passed.
   * @throws {UntainerError} `ERR_VM` with fsck.erofs' complaint when it does not pass.
   */
  async check(image: string): Promise<void> {
    const unmount = await this.#vm.mountFile(
      '/run/unc/check',
      'image.erofs',
      await fileSource(image),
    );
    try {
      await this.#vm.sh('/bin/sh /run/unc/bin/build check /run/unc/check/image.erofs', LONG);
    } finally {
      await unmount();
    }
  }

  /**
   * A hash of an erofs image's tree as the guest's kernel reads it: SHA-256 of a tar of every
   * path, its attributes and content. Two images with the same tree, laid out differently, have
   * the same hash; it does not depend on untainer's own erofs reader.
   *
   * @param image - Path of the image on the host.
   * @returns The hash, hex.
   * @throws {UntainerError} `ERR_VM` when the image cannot be mounted or read whole.
   */
  async treeDigest(image: string): Promise<string> {
    const unmount = await this.#vm.mountFile(
      '/run/unc/sum',
      'image.erofs',
      await fileSource(image),
    );
    try {
      const out = await this.#vm.sh(
        '/bin/sh /run/unc/bin/build treesum /run/unc/sum/image.erofs',
        LONG,
      );
      return out.trim().split(/\s+/)[0]!;
    } finally {
      await unmount();
    }
  }

  /**
   * Copy /run/unc/work/image.erofs out of the VM.
   *
   * @param out - Where to write it on the host.
   * @returns A promise that settles once `out` is complete.
   * @throws {UntainerError} `ERR_VM` when the copy fails.
   */
  async #copyOut(out: string): Promise<void> {
    const copy = await this.#vm.spawn('exec /bin/cat /run/unc/work/image.erofs');
    void copy.stdin.close().catch(() => {});
    const errors = new Response(copy.stderr).text();
    await pipeline(Readable.fromWeb(copy.stdout as never), createWriteStream(out));
    const end = await copy.ended;
    if (end.exitCode !== 0) {
      throw new UntainerError(
        'ERR_VM',
        `copying the image out of the builder failed: ${await errors}`,
      );
    }
  }

  /**
   * Run a sh script in the builder VM, with the toolbox's `getfattr` and friends available at
   * /run/unc/toolbox. For tests that inspect what the builder made.
   *
   * @param script - Shell code.
   * @returns What it printed to stdout.
   * @throws {UntainerError} `ERR_VM` when the script fails.
   */
  sh(script: string): Promise<string> {
    return this.#vm.sh(script, LONG);
  }

  /**
   * Serve a host file in the builder VM at `<path>/<name>`.
   *
   * @param path - Guest directory.
   * @param name - File name in it.
   * @param file - Host file.
   * @returns A function that unmounts it.
   */
  async mountHostFile(path: string, name: string, file: string): Promise<() => Promise<void>> {
    return this.#vm.mountFile(path, name, await fileSource(file));
  }

  /**
   * Power the builder VM off.
   *
   * @returns A promise that settles once it is gone.
   */
  close(): Promise<void> {
    return this.#vm.shutdown();
  }
}

/**
 * Find the attributes of the image's root directory: from the topmost layer whose tar has an
 * entry for `./`, or Docker's defaults when no layer has one.
 *
 * @param tars - Paths of the uncompressed layer tars, bottom layer first.
 * @returns Owner, mode and mtime of the root.
 * @throws {Error} When a tar cannot be read.
 */
export async function rootAttributes(tars: readonly string[]): Promise<RootAttributes> {
  let root = DEFAULT_ROOT;
  for (const tar of tars) {
    for await (const entry of readTar(createReadStream(tar), { data: false })) {
      if (entry.type === 'dir' && entry.name.split('/').every((p) => p === '' || p === '.')) {
        root = { uid: entry.uid, gid: entry.gid, mode: entry.mode, mtime: Math.floor(entry.mtime) };
      }
    }
  }
  return root;
}
