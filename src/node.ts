// The Node entry of `untainer`.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { homedir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { UntainerError } from './core/errors.ts';
import { parseManifest } from './core/manifest.ts';
import type { Runtime } from './runtime/runtime.ts';
import { chunkedLayer } from './runtime/chunked.ts';
import { netPolicy } from './runtime/net-policy.ts';
import { nodeDecoder } from './build/decoder.ts';
import { fetchImage } from './runtime/http.ts';
import { removedFilesOf } from './runtime/removed.ts';
import { resolveReference } from './runtime/resolvers.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { ChunkSource, ChunkStore, LoadImageOptions } from './types/chunks.ts';
import type { Image } from './types/image.ts';
import type { Container } from './runtime/container.ts';
import type { PublishedPort, PublishOptions } from './types/container.ts';
import type { LayerIndex } from './types/pack.ts';
import type { Platform, RuntimeOptions } from './types/runtime.ts';
import type { Volume } from './types/volume.ts';
import type { DirectNet, NetPolicyOptions, PolicyNet } from './types/net.ts';
import type { NetBackend } from './types/vm.ts';
import { directNetwork, fileDisk, hostDirFs } from './runtime/vm-node.ts';

export * from './shared.ts';

const platform: Platform = {
  helper,
  loadImage,
  hostDirFs: async (path) => hostDirFs(path),
  disk: nodeDisk,
};

/**
 * A network for the guest that makes its connections from this process, to wherever this
 * process can connect: the internet, and also this host's own services and its local network.
 * Wrap it in `policyBackend()` to keep the guest to the internet. It is unkernel's direct
 * network as a spec, so it works with `worker: true` too.
 *
 * @returns The network, for `createRuntime({ net })`.
 */
export function directBackend(): DirectNet {
  return { kind: 'net', backend: { kind: 'direct' } };
}

/**
 * Keep the guest's connections to the internet: each TCP connection and UDP flow is checked
 * when it is made, on the address it goes to, and refused when that is the host's loopback, one
 * of its own addresses, a private, shared or link-local range (with cloud metadata at
 * 169.254.169.254), multicast, reserved, or the IPv6 equivalents. A name a backend would dial
 * is resolved first and dialled at the address that was checked. The policy runs on this
 * thread: a runtime given it runs the VM on this thread unless told otherwise, and refuses
 * `worker: true` (`ERR_UNSUPPORTED`).
 *
 * @example
 * createRuntime({ net: policyBackend(directBackend()) });                    // the internet only
 * createRuntime({ net: policyBackend(directBackend(), { private: false }) }); // everything
 *
 * @param inner - What makes the connections: `directBackend()`, or an unkernel backend object.
 * @param options - `private: false` lets everything through; `onBlocked` hears of refusals.
 * @returns The network, for `createRuntime({ net })`.
 */
export function policyBackend<T extends DirectNet | NetBackend>(
  inner: T,
  options: NetPolicyOptions = {},
): T | PolicyNet {
  if (options.private === false) return inner;
  return {
    kind: 'untainer-policy',
    inner: isDirect(inner) ? directNetwork : () => inner,
    policy: netPolicy(options, {
      lookup: async (name) => (await lookup(name, { all: true })).map((a) => a.address),
      ownAddresses: () =>
        Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address)),
    }),
  };
}

/**
 * Whether a network is `directBackend()`'s spec, not a backend object.
 *
 * @param net - The network.
 * @returns True for the spec.
 */
function isDirect(net: DirectNet | NetBackend): net is DirectNet {
  return (net as { kind?: unknown }).kind === 'net';
}

/**
 * A persistent disk on Node: a sparse ext4 file under `~/.cache/untainer/disks/`, made on first
 * use, and a lock file next to it with this process's pid (two kernels writing one ext4 would
 * break it; a lock whose process is gone is taken over).
 *
 * @param name - The disk's name.
 * @returns The disk spec, held until `release()`.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when a live process (this one too) has the disk.
 */
async function nodeDisk(name: string): Promise<{ spec: unknown; release(): void }> {
  const dir = join(cacheDir(), 'disks');
  const path = join(dir, `${name}.ext4`);
  const lock = `${path}.lock`;
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (pid && isAlive(pid)) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `disk ${name} is in use by ${pid === process.pid ? 'another runtime of this process' : `process ${pid}`}`,
      );
    }
    writeFileSync(lock, String(process.pid));
  }
  try {
    return {
      spec: await fileDisk(path, existsSync(path)),
      release: () => rmSync(lock, { force: true }),
    };
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }
}

/**
 * Whether a process is alive.
 *
 * @param pid - The process.
 * @returns True while it runs (also when it belongs to another user).
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A directory of the host as a container volume (Node only): the container reads and writes the
 * host's files there. The container sees every file in it owned by its own user (the host's
 * owners mean nothing in the guest); permission bits go through.
 *
 * @param path - The directory; relative to the working directory, created if missing.
 * @param options - `readOnly`: the container cannot write it.
 * @returns The volume.
 * @example
 * await rt.run('postgres', { volumes: { '/var/lib/postgresql/data': hostVolume('./pgdata') } });
 */
export function hostVolume(path: string, options: { readOnly?: boolean } = {}): Volume {
  mkdirSync(resolve(path), { recursive: true });
  // the directory itself, when the path is a symlink to it: unkernel serves a directory
  const dir = realpathSync(resolve(path));
  return { kind: 'host', path: dir, ...(options.readOnly ? { readOnly: true } : {}) };
}

/**
 * Boot a VM and return a runtime for containers in it.
 *
 * @param options - Images to know up front, memory, network, logging.
 * @returns The runtime.
 * @throws {UntainerError} `ERR_VM` when the VM cannot boot, `ERR_MANIFEST` for an image whose
 *   layer sources do not match its manifest.
 * @example
 * import { createRuntime, loadImage } from 'untainer';
 * const rt = await createRuntime({ images: [loadImage('./images/hello')] });
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  // UNTAINER_WORKER=0: this thread by default (as a test suite's run in both modes asks)
  const inline = options.worker === undefined && process.env.UNTAINER_WORKER === '0';
  return createRuntimeWith(platform, inline ? { ...options, worker: false } : options);
}

/**
 * Load an image: from a local image directory, as `untainer build` writes it (`manifest.json`,
 * `layers/<hex>.json` and `chunks/`), or over HTTP from a URL. Chunks are read only when the
 * guest touches them. Over HTTP, fetched chunks and layer indexes are kept in a store, by
 * default in the cache directory, so a second start fetches only the manifest.
 *
 * @param location - The image directory (or `file:` URL), an `http:` or `https:` URL of the
 *   image's directory or of its `manifest.json`, or a reference such as `gh:user/repo/path#v1`
 *   (see `resolveReference()`).
 * @param options - Store, cache of decompressed chunks, and for URLs headers and fetch.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or a layer index is missing,
 *   `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid.
 * @example
 * const local = await loadImage('./dist/postgres-17-alpine');
 * const remote = await loadImage('https://cdn.example/postgres-17-alpine/');
 */
export async function loadImage(location: string, options: LoadImageOptions = {}): Promise<Image> {
  const resolved = location.startsWith('file:')
    ? undefined
    : await resolveReference(location, options.resolvers, { fetch: options.fetch });
  for (const warning of resolved?.warnings ?? []) (options.onWarning ?? console.warn)(warning);
  if (resolved) {
    return fetchImage(resolved.baseUrl, nodeDecoder, {
      ...options,
      headers: { ...resolved.headers, ...options.headers },
      store: options.store ?? dirStore(join(cacheDir(), 'chunks')),
    });
  }
  const dir = location.startsWith('file:') ? fileURLToPath(location) : location;
  const manifest = parseManifest(JSON.parse(await readText(join(dir, 'manifest.json'), dir)));
  const source: ChunkSource = {
    fetchChunk: async (_layer, hash) =>
      new Uint8Array(await readFile(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))),
  };
  const layers = await Promise.all(
    manifest.layers.map(async (layer) => {
      const index = JSON.parse(
        await readText(join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.json`), dir),
      ) as LayerIndex;
      return chunkedLayer({
        layer,
        index,
        source,
        decoder: nodeDecoder,
        store: options.store,
        cache: options.cache,
      });
    }),
  );
  return {
    manifest,
    layers,
    removedFiles: removedFilesOf(
      manifest,
      async (_layer, hash) => new Uint8Array(await readFile(join(dir, 'slim', `${hash}.json`))),
    ),
    ...(manifest.snapshot
      ? {
          snapshot: async () => {
            const info = manifest.snapshot!;
            const file = new Uint8Array(await readFile(join(dir, info.file)));
            const { out, written } = await nodeDecoder.decode(
              file,
              info.sha256,
              new Uint8Array(info.size),
            );
            return out.subarray(0, written);
          },
          snapshotStored: async () => true,
        }
      : {}),
  };
}

/**
 * A chunk store in a directory: one file per key, in subdirectories named after the key's
 * first two characters. Writes go through a temporary file, so a reader never sees half a chunk.
 *
 * @param dir - The directory; created when needed.
 * @returns The store.
 * @example
 * const image = await loadImage('https://cdn.example/app/', { store: dirStore('./chunks') });
 */
export function dirStore(dir: string): ChunkStore {
  /**
   * The file of a key.
   *
   * @param key - The key.
   * @returns Its path.
   */
  const path = (key: string) => join(dir, key.slice(0, 2), key);
  return {
    async get(key) {
      return readFile(path(key)).then(
        (b) => new Uint8Array(b),
        () => undefined,
      );
    },
    async put(key, data) {
      const file = path(key);
      await mkdir(join(dir, key.slice(0, 2)), { recursive: true });
      const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(temp, data);
      await rename(temp, file);
    },
    async has(key) {
      return access(path(key)).then(
        () => true,
        () => false,
      );
    },
  };
}

/**
 * The directory untainer caches into: `$XDG_CACHE_HOME/untainer`, or ~/.cache/untainer.
 *
 * @returns The directory.
 */
function cacheDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'untainer');
}

/**
 * Read a text file of an image directory.
 *
 * @param path - The file.
 * @param dir - The image directory, for the error message.
 * @returns The file's text.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when it cannot be read.
 */
async function readText(path: string, dir: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw new UntainerError(
      'ERR_IMAGE_NOT_FOUND',
      `no image at ${dir} (cannot read ${path.slice(dir.length + 1)})`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Read the guest helper binary that ships next to the package's `dist/` directory.
 *
 * @returns The bytes of `guest/unc-helper.aarch64`.
 * @throws {Error} When the file cannot be read, as `readFile()` does.
 */
async function helper(): Promise<Uint8Array> {
  return new Uint8Array(
    await readFile(new URL('../src/guest/unc-helper.aarch64', import.meta.url)),
  );
}

/**
 * Publish a container's port on this machine: listen on a host port and pass each connection to
 * the container's port through the VM (the guest has no network of its own the host could
 * reach). Node only; a browser cannot listen.
 *
 * @param container - The container.
 * @param options - Host port (0 for any free one), container port, and the host address
 *   (default `127.0.0.1`).
 * @returns The published port; `close()` stops it.
 * @throws {UntainerError} `ERR_PORT_IN_USE` when the host port is taken, `ERR_UNSUPPORTED` for an
 *   address that cannot be listened on.
 * @example
 * const web = await rt.run('hello');
 * const port = await publishPort(web, { hostPort: 8080, containerPort: 8080 });
 * console.log(port.url); // http://127.0.0.1:8080/
 */
export async function publishPort(
  container: Container,
  options: PublishOptions,
): Promise<PublishedPort> {
  const host = options.host ?? '127.0.0.1';
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void container.connect(options.containerPort).then(
      (upstream) => {
        /**
         * Close both ends when either side fails.
         *
         * @returns Nothing.
         */
        const closeBoth = () => {
          upstream.close();
          socket.destroy();
        };
        socket.once('close', () => upstream.close());
        void Readable.fromWeb(upstream.readable as never)
          .on('error', closeBoth)
          .pipe(socket)
          .on('error', closeBoth);
        void Readable.toWeb(socket)
          .pipeTo(upstream.writable as WritableStream)
          .catch(closeBoth);
      },
      // nothing listens on the container port (yet), or the container ended
      () => socket.destroy(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'EADDRINUSE'
          ? new UntainerError(
              'ERR_PORT_IN_USE',
              `port ${options.hostPort} on ${host} is in use; publish on another one (-p <free port>:${options.containerPort})`,
              { cause: error },
            )
          : new UntainerError(
              'ERR_UNSUPPORTED',
              `cannot listen on ${host}:${options.hostPort}: ${error.message}`,
              {
                cause: error,
              },
            ),
      );
    });
    server.listen(options.hostPort, host, () => resolve());
  });
  const hostPort = (server.address() as { port: number }).port;
  void container.wait().then(() => server.close());
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${hostPort}/`,
    hostPort,
    containerPort: options.containerPort,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
