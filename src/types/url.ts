import type { Container } from '../runtime/container.ts';
import type { CookieJar } from '../web/cookies.ts';

/** What to publish as a URL: a container's port, through untainer's service worker. */
export interface PublishUrlOptions {
  /** The container's port. */
  containerPort: number;
  /**
   * The URL of untainer's service worker script (the package's `untainer/sw`, `dist/sw.mjs`),
   * served from the page's origin. The published URLs live under `__untainer__/` next to it.
   */
  worker: string | URL;
}

/** A container port published as a URL of the page's origin (browsers only). */
export interface PublishedUrl {
  /** The URL of the container's `/`, ending with a slash: for an iframe or another tab. */
  readonly url: string;
  /** The container's port. */
  readonly containerPort: number;
  /**
   * Stop answering at the URL and end the requests under way.
   *
   * @returns A promise that settles once nothing is answered any more.
   */
  close(): Promise<void>;
}

/** What a page keeps for a URL it published. */
export interface PublishedEntry {
  container: Container;
  /** The container's port. */
  port: number;
  /** The published URL's path, without the trailing slash. */
  base: string;
  /** The requests under way. */
  aborts: Set<AbortController>;
  /** The cookies the container's server set. */
  cookies: CookieJar;
}

/** A request for a published URL, from the service worker to every page of the origin. */
export interface UrlRequest {
  untainer: 'fetch';
  /** The published URL's first path segment: which container and port. */
  key: string;
  method: string;
  /** The path and query for the container. */
  path: string;
  headers: Array<[string, string]>;
  body?: ArrayBuffer;
}

/** What a page answers on the request's port; `refuse` when the key is not its own. */
export type UrlReply =
  | { type: 'refuse' }
  | { type: 'accept' }
  | {
      type: 'head';
      status: number;
      statusText: string;
      headers: Array<[string, string]>;
      /** Whether chunks follow. */
      body: boolean;
    }
  | { type: 'chunk'; bytes: Uint8Array }
  | { type: 'end' }
  | { type: 'error'; message: string };

/** A page (or frame) of the origin, as the service worker sees it. */
export interface UrlClient {
  readonly url: string;
  postMessage(message: UrlRequest, transfer: Transferable[]): void;
}

/** A request the service worker is asked to answer. */
export interface UrlFetchEvent {
  readonly request: Request;
  /** The page or frame that asks; empty for a navigation. */
  readonly clientId: string;
  respondWith(response: Promise<Response>): void;
  waitUntil(promise: Promise<unknown>): void;
}

/** What a service worker's global scope offers untainer's worker. */
export interface UrlWorkerScope {
  readonly location: { origin: string };
  readonly registration: { scope: string };
  readonly clients: {
    get(id: string): Promise<UrlClient | undefined>;
    matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<UrlClient[]>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install', listener: () => void): void;
  addEventListener(type: 'activate' | 'fetch', listener: (event: UrlFetchEvent) => void): void;
}

/** A request for the HTTP/1.1 client that answers published URLs (`src/web/http1.ts`). */
export interface Http1Request {
  method: string;
  /** The path and query, as the request line takes it. */
  path: string;
  /** The `Host` header: the address the container's server is asked at. */
  host: string;
  /** The request's headers; the ones a connection owns (`Connection`, `Content-Length`) are set by the client. */
  headers: Array<[string, string]>;
  body?: ArrayBuffer;
}

/** A response as the HTTP/1.1 client read it: every header as it was sent, `Set-Cookie` too. */
export interface Http1Response {
  status: number;
  statusText: string;
  /** The headers in the order they came, names in lower case, without the connection's own. */
  headers: Array<[string, string]>;
  /** The body, decoded from its transfer encoding; undefined for a response that has none. */
  body?: ReadableStream<Uint8Array>;
}

/** A cookie in a published URL's jar. */
export interface StoredCookie {
  name: string;
  value: string;
  /** The path it is sent under, in the container's paths. */
  path: string;
  /** When it ends, in milliseconds since the epoch; undefined for one that lasts as long as the jar. */
  expires?: number;
  /** The order it was first set in: among cookies of one path, the earlier goes first. */
  order: number;
}
