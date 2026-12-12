// publishUrl()'s side of the page, with a fake service worker container: what the page answers to
// the worker's requests. The worker itself and real frames are in test/browser.browser.test.ts.
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { publishUrl } from '../src/web/url.ts';
import type { Container } from '../src/runtime/container.ts';
import type { UrlReply, UrlRequest } from '../src/types/url.ts';

// the page listens to the worker once, however many URLs it publishes: kept across the tests
let listener: ((event: MessageEvent) => void) | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Stand in for a page with service workers: `navigator.serviceWorker` and `location`.
 *
 * @returns The registrations asked for, and a way to send the page a worker's request.
 */
function fakePage(): {
  registered: Array<{ script: string; scope: string }>;
  ask(request: Partial<UrlRequest>): Promise<UrlReply[]>;
} {
  const registered: Array<{ script: string; scope: string }> = [];
  vi.stubGlobal('location', { href: 'https://site.test/app/index.html' });
  vi.stubGlobal('navigator', {
    serviceWorker: {
      register: async (script: URL, options: { scope: string }) => {
        registered.push({ script: script.href, scope: options.scope });
        return { active: { state: 'activated' } };
      },
      addEventListener: (_type: string, handler: (event: MessageEvent) => void) => {
        listener = handler;
      },
      startMessages: () => {},
    },
  });
  return {
    registered,
    ask: (request) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        const replies: UrlReply[] = [];
        port1.onmessage = ({ data }: MessageEvent<UrlReply>) => {
          replies.push(data);
          if (data.type === 'refuse' || data.type === 'end' || data.type === 'error') {
            port1.close();
            resolve(replies);
          }
        };
        listener!({
          data: { untainer: 'fetch', method: 'GET', path: '/', headers: [], ...request },
          ports: [port2],
        } as unknown as MessageEvent);
      }),
  };
}

/**
 * A container that answers `fetch()` with what a function returns.
 *
 * @param respond - The answer for a request.
 * @returns The container, and the requests it got.
 */
function fakeContainer(respond: (url: URL, init: RequestInit) => Response): {
  container: Container;
  asked: Array<{ url: string; init: RequestInit }>;
} {
  const asked: Array<{ url: string; init: RequestInit }> = [];
  const container = {
    name: 'my app',
    fetch: async (url: URL, init: RequestInit) => {
      asked.push({ url: url.href, init });
      return respond(url, init);
    },
  } as unknown as Container;
  return { container, asked };
}

/**
 * The key of a published URL: its first path segment under the scope.
 *
 * @param url - The published URL.
 * @returns The key.
 */
function keyOf(url: string): string {
  return /__untainer__\/([^/]+)\/$/.exec(url)![1]!;
}

test('refuses without service workers, as on Node', async () => {
  const { container } = fakeContainer(() => new Response('x'));
  await expect(publishUrl(container, { containerPort: 80, worker: '/sw.mjs' })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_UNSUPPORTED' }),
  );
});

test('registers the worker for __untainer__/ next to it and gives a URL under that scope', async () => {
  const page = fakePage();
  const { container } = fakeContainer(() => new Response('x'));
  const web = await publishUrl(container, { containerPort: 3000, worker: '/assets/sw.mjs' });
  expect(page.registered).toEqual([
    { script: 'https://site.test/assets/sw.mjs', scope: 'https://site.test/assets/__untainer__/' },
  ]);
  expect(web.url).toMatch(
    /^https:\/\/site\.test\/assets\/__untainer__\/my%20app-3000-[0-9a-z]+\/$/,
  );
  expect(web.containerPort).toBe(3000);
});

test("answers the worker's request with the container's response, in chunks", async () => {
  const page = fakePage();
  const { container, asked } = fakeContainer(
    () => new Response('hello', { status: 201, headers: { 'x-from': 'container' } }),
  );
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const body = new TextEncoder().encode('posted').buffer;
  const replies = await page.ask({
    key: keyOf(web.url),
    method: 'POST',
    path: '/api?x=1',
    headers: [['content-type', 'text/plain']],
    body,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.url).toBe('http://localhost:3000/api?x=1');
  expect(asked[0]!.init).toMatchObject({
    method: 'POST',
    headers: [['content-type', 'text/plain']],
    body,
    redirect: 'manual',
  });
  expect(replies.map((r) => r.type)).toEqual(['accept', 'head', 'chunk', 'end']);
  expect(replies[1]).toMatchObject({ status: 201, body: true });
  expect((replies[1] as { headers: string[][] }).headers).toContainEqual(['x-from', 'container']);
  expect(new TextDecoder().decode((replies[2] as { bytes: Uint8Array }).bytes)).toBe('hello');
});

test('refuses a key it did not publish, and its own after close()', async () => {
  const page = fakePage();
  const { container } = fakeContainer(() => new Response('x'));
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  expect(await page.ask({ key: 'another-80-abc' })).toEqual([{ type: 'refuse' }]);
  await web.close();
  expect(await page.ask({ key: keyOf(web.url) })).toEqual([{ type: 'refuse' }]);
});

test("keeps the container's redirects under the published URL, and lets others leave", async () => {
  const page = fakePage();
  const locations: Record<string, string> = {
    '/dir': '/dir/',
    '/relative/a': 'b?c=1',
    '/absolute': 'http://localhost:3000/login#top',
    '/away': 'https://example.com/',
  };
  const { container } = fakeContainer(
    (url) => new Response(null, { status: 302, headers: { location: locations[url.pathname]! } }),
  );
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const base = new URL(web.url).pathname.slice(0, -1);
  /**
   * The Location the page passes on for a request.
   *
   * @param path - The request's path.
   * @returns The header's value.
   */
  const location = async (path: string) => {
    const head = (await page.ask({ key: keyOf(web.url), path }))[1] as { headers: string[][] };
    return head.headers.find(([name]) => name === 'location')![1];
  };
  expect(await location('/dir')).toBe(`${base}/dir/`);
  expect(await location('/relative/a')).toBe(`${base}/relative/b?c=1`);
  expect(await location('/absolute')).toBe(`${base}/login#top`);
  expect(await location('/away')).toBe('https://example.com/');
});

test('a response without a body, and a failed fetch', async () => {
  const page = fakePage();
  let fail = false;
  const { container } = fakeContainer(() => {
    if (fail) throw new Error('container web is not running');
    return new Response(null, { status: 204 });
  });
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const empty = await page.ask({ key: keyOf(web.url) });
  expect(empty.map((r) => r.type)).toEqual(['accept', 'head', 'end']);
  expect(empty[1]).toMatchObject({ status: 204, body: false });
  fail = true;
  expect(await page.ask({ key: keyOf(web.url) })).toEqual([
    { type: 'accept' },
    { type: 'error', message: 'container web is not running' },
  ]);
});
