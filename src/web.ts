// The browser entry of `untainer`.
import type { Runtime } from './runtime/runtime.ts';
import { createRuntimeWith } from './runtime/runtime.ts';
import type { Platform, RuntimeOptions } from './types/runtime.ts';
import type { LoadImageOptions } from './types/chunks.ts';
import type { Image } from './types/image.ts';
import type { WispNet } from './types/net.ts';
import { UntainerError } from './core/errors.ts';
import { fetchImage } from './runtime/http.ts';
import { resolveReference } from './runtime/resolvers.ts';
import { workerDecoder } from './web/decoder.ts';
import { browserStore } from './web/stores.ts';
import { Vm } from './runtime/vm.ts';

export * from './shared.ts';
export { browserStore, indexedDbStore, opfsStore } from './web/stores.ts';

const platform: Platform = { helper, loadImage, disk: browserDisk };

/**
 * A network for the guest in a browser: its TCP connections and UDP flows go over one WebSocket
 * to a wisp server, which makes them from where it runs. A page cannot open sockets, so without
 * such a server a container in a page reaches nothing outside the VM. It is unkernel's wisp
 * network as a spec, so the VM stays in a worker.
 *
 * The server decides what is reached, and it resolves the names: the guest sees made-up
 * addresses, and a connection the server refuses ends in the guest as one that was reset. The
 * server sees the names and ports the guest connects to and what it sends in the clear; TLS
 * from the guest is end to end. A runtime with a network boots cold, also with `warmStart`.
 *
 * @example
 * createRuntime({ net: wispBackend('wss://wisp.example.com/') });
 *
 * @param servers - The wisp server's WebSocket URL, ending with a slash (`wss://` on an https
 *   page; a browser refuses `ws://` there, except to localhost). Of several, unkernel uses the
 *   one that answers first.
 * @returns The network, for `createRuntime({ net })`.
 */
export function wispBackend(servers: string | string[]): WispNet {
  return { kind: 'net', backend: { kind: 'wisp', servers } };
}

/**
 * Do nothing: the release of a disk that holds no lock (no Web Locks in this context).
 *
 * @returns Nothing.
 */
function noop(): void {}

/**
 * A persistent disk in a browser: unkernel's data disk in the origin's IndexedDB, held under a
 * Web Lock while a runtime has it, so that no other runtime of this tab or another tab opens it
 * at the same time.
 *
 * @param name - The disk's name.
 * @returns The disk spec, held until `release()`.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when another runtime has the disk.
 */
async function browserDisk(name: string): Promise<{ spec: unknown; release(): void }> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  let release: () => void = noop;
  if (locks) {
    await new Promise<void>((resolve, reject) => {
      void locks.request(`untainer-disk:${name}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(
            new UntainerError(
              'ERR_UNSUPPORTED',
              `disk ${name} is in use by another runtime (of this tab or another one)`,
            ),
          );
          return undefined;
        }
        // held until the runtime lets go of it
        return new Promise<void>((done) => {
          release = done;
          resolve();
        });
      });
    });
  }
  return { spec: Vm.browserDisk(name), release: () => release() };
}

/**
 * Boot a VM and return a runtime for containers in it.
 *
 * @param options - Images to know up front, memory, network, logging.
 * @returns The runtime.
 * @throws {UntainerError} `ERR_VM` when the VM cannot boot, `ERR_MANIFEST` for an image whose
 *   layer sources do not match its manifest, `ERR_UNSUPPORTED` for a token (`auth`), which a
 *   browser never uses.
 */
export function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  if (options.auth) return Promise.reject(noTokens());
  return createRuntimeWith(platform, options);
}

/**
 * The error for a token given in a browser.
 *
 * @returns `ERR_UNSUPPORTED`.
 */
function noTokens(): UntainerError {
  return new UntainerError(
    'ERR_UNSUPPORTED',
    'a token (auth) is not used in a browser: whatever a page holds, its visitors can read. ' +
      'Serve the image from a public host, or load it through a server of your own.',
  );
}

/**
 * Fetch the guest helper binary, which ships next to the package's `dist/` directory.
 *
 * @returns The bytes of `guest/unc-helper.aarch64`.
 * @throws {TypeError} When the request fails, as `fetch()` does.
 */
async function helper(): Promise<Uint8Array> {
  const res = await fetch(new URL('../src/guest/unc-helper.aarch64', import.meta.url));
  return new Uint8Array(await res.arrayBuffer());
}

let store: ReturnType<typeof browserStore> | undefined;

/**
 * Load an image over HTTP. Chunks are fetched only when the guest touches them, decompressed and
 * checked in a worker, and kept in the browser's storage (OPFS, else IndexedDB), so a second
 * start in the same browser fetches only the manifest.
 *
 * @param url - The image's base URL or the URL of its `manifest.json` (relative to the page), or
 *   a reference such as `gh:user/repo/path#v1` (see `resolveReference()`).
 * @param options - Store, cache of decompressed chunks, headers, fetch.
 * @returns The image.
 * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` when the manifest or a layer index cannot be
 *   fetched, `ERR_SCHEMA` or `ERR_MANIFEST` when the manifest is invalid, `ERR_UNSUPPORTED` for a
 *   token (`auth`), which a browser never uses.
 * @example
 * const rt = await createRuntime({ worker: true });
 * const app = await rt.run(await loadImage('/images/node-hello/'), { probe: 'http:3000/' });
 */
export async function loadImage(url: string | URL, options: LoadImageOptions = {}): Promise<Image> {
  if (options.auth) throw noTokens();
  store ??= browserStore();
  const resolved =
    typeof url === 'string'
      ? await resolveReference(url, options.resolvers, { fetch: options.fetch })
      : undefined;
  for (const warning of resolved?.warnings ?? []) (options.onWarning ?? console.warn)(warning);
  const absolute = resolved ? resolved.baseUrl : new URL(url, globalThis.location?.href);
  const headers = resolved ? { ...resolved.headers, ...options.headers } : options.headers;
  return fetchImage(absolute, workerDecoder, {
    ...options,
    headers,
    store: options.store ?? store,
  });
}
