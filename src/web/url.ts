// A container's port as a URL of the page's origin: untainer's service worker (./sw.ts) passes
// each request for the URL to this page, which asks the container's server over a connection of
// its own (./http1.ts) and keeps the cookies the server sets (./cookies.ts).
import { UntainerError } from '../core/errors.ts';
import type { Container } from '../runtime/container.ts';
import type {
  PublishedEntry,
  PublishedUrl,
  PublishUrlOptions,
  UrlReply,
  UrlRequest,
} from '../types/url.ts';
import { CookieJar } from './cookies.ts';
import { exchange } from './http1.ts';

/** What this page publishes, by key. */
const published = new Map<string, PublishedEntry>();
let listening = false;

/** What a response needs for a frame of a cross-origin isolated page to load it. */
const ISOLATED = [
  ['cross-origin-embedder-policy', 'require-corp'],
  ['cross-origin-resource-policy', 'same-origin'],
] as const;

/** Statuses whose response has no body: `new Response()` refuses one for them. */
const NO_BODY = new Set([204, 205, 304]);

/** Statuses a service worker's `Response` cannot have: the page gets a 502 for them. */
const NOT_A_RESPONSE = new Set([101]);

/**
 * Wait until a registration's service worker is active, so that a request for a published URL
 * reaches it and not the network.
 *
 * @param registration - The registration.
 * @returns A promise that settles once the worker is active.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when the worker fails to install.
 */
function active(registration: ServiceWorkerRegistration): Promise<void> {
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker || worker.state === 'activated') return Promise.resolve();
  return new Promise((resolve, reject) => {
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') resolve();
      if (worker.state === 'redundant') {
        reject(new UntainerError('ERR_UNSUPPORTED', 'the service worker did not install'));
      }
    });
  });
}

/**
 * A redirect's `Location` as the browser has to see it: one that stays in the container (a path,
 * or a URL of the address the container was asked at) moves under the published URL; one that
 * leaves it stays as it is.
 *
 * @param location - The header's value.
 * @param asked - The URL the container was asked at.
 * @param base - The published URL's path, without the trailing slash.
 * @returns The value for the browser.
 */
function relocate(location: string, asked: URL, base: string): string {
  const to = new URL(location, asked);
  return to.origin === asked.origin ? base + to.pathname + to.search + to.hash : location;
}

/**
 * Answer one request of the service worker with the container's response: the head, then the
 * body in chunks as it arrives.
 *
 * @param entry - The published port.
 * @param request - The request.
 * @param reply - Where the answer goes; a message on it ends the request.
 * @returns A promise that settles once the answer is sent.
 */
async function answer(
  entry: PublishedEntry,
  request: UrlRequest,
  reply: MessagePort,
): Promise<void> {
  /**
   * Send a part of the answer.
   *
   * @param message - The part.
   * @param transfer - Buffers to hand over instead of copying.
   * @returns Nothing.
   */
  const send = (message: UrlReply, transfer: Transferable[] = []) =>
    reply.postMessage(message, transfer);
  const abort = new AbortController();
  entry.aborts.add(abort);
  reply.onmessage = () => abort.abort();
  try {
    // the address the container's server sees; its redirects are told apart from others by it
    const asked = new URL(request.path, `http://localhost:${entry.port}`);
    const cookie = entry.cookies.header(request.path);
    const response = await exchange(
      await entry.container.connect(entry.port),
      {
        method: request.method,
        path: request.path,
        host: asked.host,
        headers: [
          // the browser's own cookies are the site's, not the container's
          ...request.headers.filter(([name]) => name.toLowerCase() !== 'cookie'),
          ...(cookie ? [['cookie', cookie] satisfies [string, string]] : []),
        ],
        body: request.body,
      },
      abort.signal,
    );
    if (NOT_A_RESPONSE.has(response.status)) {
      void response.body?.cancel();
      throw new Error(`the container answered ${response.status}, which a page cannot be given`);
    }
    const headers: Array<[string, string]> = [];
    for (const [name, value] of response.headers) {
      // kept here: a service worker's response cannot set a cookie
      if (name === 'set-cookie') entry.cookies.set(value, request.path);
      else headers.push([name, name === 'location' ? relocate(value, asked, entry.base) : value]);
    }
    // a cross-origin isolated page embeds only frames that are isolated too
    if (globalThis.crossOriginIsolated) {
      for (const [name, value] of ISOLATED) {
        if (!headers.some(([n]) => n === name)) headers.push([name, value]);
      }
    }
    const body = response.body && !NO_BODY.has(response.status) ? response.body : undefined;
    if (!body) void response.body?.cancel();
    send({
      type: 'head',
      status: response.status,
      statusText: response.statusText,
      headers,
      body: Boolean(body),
    });
    const reader = body?.getReader();
    for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
      // a copy of its own: the stream's chunk may be a view of a buffer the VM still uses, or of
      // shared memory, which cannot be handed over
      const bytes = part.value.slice();
      send({ type: 'chunk', bytes }, [bytes.buffer]);
    }
    send({ type: 'end' });
  } catch (error) {
    send({ type: 'error', message: (error as Error).message });
  } finally {
    entry.aborts.delete(abort);
  }
}

/**
 * Take a message of the service worker: a request for a published URL. Every page of the origin
 * gets it; the one that published the key accepts and answers, the others refuse.
 *
 * @param event - The message, with the port to answer on.
 * @returns Nothing.
 */
function onMessage(event: MessageEvent<UrlRequest | undefined>): void {
  const reply = event.ports[0];
  if (event.data?.untainer !== 'fetch' || !reply) return;
  const entry = published.get(event.data.key);
  if (!entry) {
    reply.postMessage({ type: 'refuse' } satisfies UrlReply);
    return;
  }
  reply.postMessage({ type: 'accept' } satisfies UrlReply);
  void answer(entry, event.data, reply);
}

/**
 * Publish a container's HTTP port as a URL of this page's origin (browsers only), for an iframe
 * or another tab: what loads there comes from the container's server. The URL is answered by
 * untainer's service worker, which passes each request to this page: it works while this page
 * is open, until `close()`. This page's own requests do not pass through the worker; it has
 * `container.fetch()`.
 *
 * What is loaded from the URL is a page of this origin, with the rights of one (its storage,
 * and this page when it is framed by it): publish only an image you trust with them. HTTP only
 * (no WebSocket). The cookies the container sets are kept by this page, for this URL and until
 * `close()`, and sent with the next requests to it; scripts of the loaded page do not see them
 * in `document.cookie`. A page from the container may load what it needs by absolute paths, and
 * the container's redirects stay under the URL; a link to an absolute path leaves it.
 *
 * @param container - The container.
 * @param options - The container's port and the URL of the service worker script.
 * @returns The published URL; `close()` stops it.
 * @throws {UntainerError} `ERR_UNSUPPORTED` where service workers are not available (Node, or a
 *   page that is not served over https or from localhost) or the script cannot be registered.
 * @example
 * const web = await publishUrl(app, { containerPort: 3000, worker: '/sw.mjs' });
 * document.querySelector('iframe').src = web.url;
 */
export async function publishUrl(
  container: Container,
  options: PublishUrlOptions,
): Promise<PublishedUrl> {
  const workers = (globalThis.navigator as Navigator | undefined)?.serviceWorker;
  if (!workers) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      'publishUrl() needs service workers: a page served over https or from localhost (on Node, use publishPort())',
    );
  }
  const script = new URL(String(options.worker), location.href);
  const scope = new URL('./__untainer__/', script);
  try {
    await active(await workers.register(script, { scope: scope.href }));
  } catch (error) {
    if (error instanceof UntainerError) throw error;
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `could not register the service worker ${script.href}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  if (!listening) {
    workers.addEventListener('message', onMessage as EventListener);
    workers.startMessages();
    listening = true;
  }
  // unique among the pages of the origin: two tabs may run a container of the same name
  const id = crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36);
  const key = `${encodeURIComponent(container.name)}-${options.containerPort}-${id}`;
  const aborts = new Set<AbortController>();
  published.set(key, {
    container,
    port: options.containerPort,
    base: scope.pathname + key,
    aborts,
    cookies: new CookieJar(),
  });
  return {
    url: `${scope.href}${key}/`,
    containerPort: options.containerPort,
    close: async () => {
      published.delete(key);
      for (const abort of aborts) abort.abort();
    },
  };
}
