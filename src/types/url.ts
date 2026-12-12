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
