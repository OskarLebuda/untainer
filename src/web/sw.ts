// untainer's service worker (`untainer/sw`): it answers the URLs `publishUrl()` gives out, by
// asking the pages of its origin for the container's response. It keeps no state, so it can be
// stopped and started by the browser at any time. Registered by `publishUrl()` with the scope
// `__untainer__/` next to this file; only pages and frames under that scope pass through it.
// No imports besides types: the file must stand on its own.
import type { UrlFetchEvent, UrlReply, UrlRequest, UrlWorkerScope } from '../types/url.ts';

const scope = self as unknown as UrlWorkerScope;
const prefix = new URL(scope.registration.scope).pathname;

/** Milliseconds the pages have to say that a URL is theirs. */
const ACCEPT_MS = 2000;

/**
 * Which published URL a URL belongs to.
 *
 * @param url - A URL.
 * @returns The key and the path for the container, or undefined for a URL outside the scope.
 */
function target(url: URL): { key: string; path: string } | undefined {
  if (url.origin !== scope.location.origin || !url.pathname.startsWith(prefix)) return undefined;
  const match = /^([^/]+)(\/.*)?$/.exec(url.pathname.slice(prefix.length));
  return match ? { key: match[1]!, path: (match[2] ?? '/') + url.search } : undefined;
}

/**
 * The answer for a URL no page serves (any more).
 *
 * @param key - The published URL's key.
 * @returns A 502.
 */
function unpublished(key: string): Response {
  return new Response(`untainer: no page of this origin publishes ${key}\n`, {
    status: 502,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

/**
 * Ask the pages of this origin for a container's response: every page gets the request, the one
 * that published the key accepts it and sends the head and the body in chunks.
 *
 * @param to - The key and the path for the container.
 * @param to.key - The key.
 * @param to.path - The path and query.
 * @param request - The request to pass on.
 * @returns The container's response, or a 502 when no page accepts or the container fails.
 */
async function relay(to: { key: string; path: string }, request: Request): Promise<Response> {
  const bodyless = request.method === 'GET' || request.method === 'HEAD';
  const body = bodyless ? undefined : await request.arrayBuffer();
  const message: UrlRequest = {
    untainer: 'fetch',
    key: to.key,
    method: request.method,
    path: to.path,
    headers: [...request.headers],
    ...(body ? { body } : {}),
  };
  const pages = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return new Promise<Response>((resolve) => {
    let waiting = pages.length;
    let accepted = false;
    const timer = setTimeout(() => !accepted && resolve(unpublished(to.key)), ACCEPT_MS);
    if (!waiting) resolve(unpublished(to.key));
    for (const page of pages) {
      const { port1, port2 } = new MessageChannel();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      // the browser gave up on the request: tell the page to end its own
      request.signal.addEventListener('abort', () => port1.postMessage('cancel'));
      port1.onmessage = ({ data }: MessageEvent<UrlReply>) => {
        if (data.type === 'refuse') {
          port1.close();
          if (--waiting === 0 && !accepted) resolve(unpublished(to.key));
        } else if (data.type === 'accept') {
          accepted = true;
          clearTimeout(timer);
        } else if (data.type === 'head') {
          const chunks = new ReadableStream<Uint8Array>({
            start: (controller) => void (stream = controller),
            cancel: () => port1.postMessage('cancel'),
          });
          resolve(
            new Response(data.body ? chunks : null, {
              status: data.status,
              statusText: data.statusText,
              headers: data.headers,
            }),
          );
        } else if (data.type === 'chunk') {
          stream?.enqueue(data.bytes);
        } else {
          if (data.type === 'error' && stream) stream.error(new Error(data.message));
          else if (data.type === 'error') {
            resolve(new Response(`untainer: ${data.message}\n`, { status: 502 }));
          } else stream?.close();
          port1.close();
        }
      };
      page.postMessage(message, [port2]);
    }
  });
}

/**
 * Answer a request of a page or frame under the scope: a URL under the scope goes to the
 * container its key names; another URL of this origin (an absolute path in a page from a
 * container) goes to the container of the page that asks; anything else goes to the network.
 *
 * @param event - The request.
 * @returns The response.
 */
async function respond(event: UrlFetchEvent): Promise<Response> {
  const url = new URL(event.request.url);
  let to = target(url);
  if (!to && url.origin === scope.location.origin && event.clientId) {
    const client = await scope.clients.get(event.clientId);
    const from = client && target(new URL(client.url));
    if (from) to = { key: from.key, path: url.pathname + url.search };
  }
  return to ? relay(to, event.request) : fetch(event.request);
}

// a new version takes over at once: the worker keeps nothing a page could miss
scope.addEventListener('install', () => void scope.skipWaiting());
scope.addEventListener('activate', (event) => event.waitUntil(scope.clients.claim()));
scope.addEventListener('fetch', (event) => event.respondWith(respond(event)));
