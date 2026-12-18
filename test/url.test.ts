// publishUrl()'s side of the page, with a fake service worker container: what the page answers to
// the worker's requests. The worker itself and real frames are in test/browser.browser.test.ts.
import { afterEach, expect, test, vi } from 'vite-plus/test';
import { publishUrl } from '../src/web/url.ts';
import type { Container } from '../src/runtime/container.ts';
import type { UrlReply, UrlRequest } from '../src/types/url.ts';
import { fakeSocket } from './support/socket.ts';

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
 * A container whose server answers each connection with what a function returns.
 *
 * @param respond - The response, as it goes over the connection, for a request's path.
 * @returns The container, and the requests its server got, as they came over the connection.
 */
function fakeContainer(respond: (path: string) => string): {
  container: Container;
  asked: Array<{ port: number; sent: string }>;
} {
  const asked: Array<{ port: number; sent: string }> = [];
  const container = {
    name: 'my app',
    connect: async (port: number) => {
      const { socket, state } = fakeSocket((sent) => [respond(sent.split(' ')[1]!)]);
      asked.push({
        port,
        get sent() {
          return state.sent;
        },
      });
      return socket;
    },
  } as unknown as Container;
  return { container, asked };
}

/** A response of two bytes, as a server writes it. */
const OK = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';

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
  const { container } = fakeContainer(() => OK);
  await expect(publishUrl(container, { containerPort: 80, worker: '/sw.mjs' })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_UNSUPPORTED' }),
  );
});

test('registers the worker for __untainer__/ next to it and gives a URL under that scope', async () => {
  const page = fakePage();
  const { container } = fakeContainer(() => OK);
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
    () => 'HTTP/1.1 201 Created\r\nX-From: container\r\nContent-Length: 5\r\n\r\nhello',
  );
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const replies = await page.ask({
    key: keyOf(web.url),
    method: 'POST',
    path: '/api?x=1',
    headers: [['content-type', 'text/plain']],
    body: new TextEncoder().encode('posted').buffer as ArrayBuffer,
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]!.port).toBe(3000);
  expect(asked[0]!.sent).toBe(
    'POST /api?x=1 HTTP/1.1\r\nHost: localhost:3000\r\ncontent-type: text/plain\r\n' +
      'Content-Length: 6\r\nConnection: close\r\n\r\nposted',
  );
  expect(replies.map((r) => r.type)).toEqual(['accept', 'head', 'chunk', 'end']);
  expect(replies[1]).toMatchObject({ status: 201, statusText: 'Created', body: true });
  expect((replies[1] as { headers: string[][] }).headers).toContainEqual(['x-from', 'container']);
  expect(new TextDecoder().decode((replies[2] as { bytes: Uint8Array }).bytes)).toBe('hello');
});

test("keeps the container's cookies and sends them back, for this URL alone", async () => {
  const page = fakePage();
  const answers: Record<string, string> = {
    '/login':
      'HTTP/1.1 303 See Other\r\nSet-Cookie: sid=abc; Path=/; HttpOnly\r\nSet-Cookie: seen=1\r\nLocation: /\r\nContent-Length: 0\r\n\r\n',
    '/logout':
      'HTTP/1.1 200 OK\r\nSet-Cookie: sid=; Path=/; Max-Age=0\r\nContent-Length: 2\r\n\r\nok',
  };
  const { container, asked } = fakeContainer((path) => answers[path] ?? OK);
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const other = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  /**
   * The Cookie header the container's server got with a request.
   *
   * @param key - The published URL's key.
   * @param path - The request's path.
   * @param headers - The headers the browser sent.
   * @returns The header's value, and the names of the headers the page was given.
   */
  const ask = async (key: string, path: string, headers: Array<[string, string]> = []) => {
    const replies = await page.ask({ key, path, headers });
    const head = replies.find((r) => r.type === 'head') as { headers: string[][] };
    return {
      cookie: /^cookie: (.*)$/im.exec(asked.at(-1)!.sent)?.[1],
      names: head.headers.map(([name]) => name),
    };
  };
  // the site's own cookie, should a browser ever show it to the worker, is not the container's
  expect((await ask(keyOf(web.url), '/', [['Cookie', 'site=1']])).cookie).toBeUndefined();
  const login = await ask(keyOf(web.url), '/login');
  expect(login.cookie).toBeUndefined();
  // the page is not given what a worker's response cannot carry
  expect(login.names).toEqual(['location', 'content-length']);
  expect((await ask(keyOf(web.url), '/')).cookie).toBe('sid=abc; seen=1');
  expect((await ask(keyOf(other.url), '/')).cookie).toBeUndefined();
  await ask(keyOf(web.url), '/logout');
  expect((await ask(keyOf(web.url), '/')).cookie).toBe('seen=1');
});

test('refuses a key it did not publish, and its own after close()', async () => {
  const page = fakePage();
  const { container } = fakeContainer(() => OK);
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
    (path) => `HTTP/1.1 302 Found\r\nLocation: ${locations[path]!}\r\nContent-Length: 0\r\n\r\n`,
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

test('a response without a body, a server that cannot be reached, and an answer that is not HTTP', async () => {
  const page = fakePage();
  let answer = 'HTTP/1.1 204 No Content\r\n\r\n';
  let fail = false;
  const { container } = fakeContainer(() => {
    if (fail) throw new Error('unreachable');
    return answer;
  });
  const connect = container.connect.bind(container);
  container.connect = async (port) => {
    if (fail) throw new Error('container web is not running');
    return connect(port);
  };
  const web = await publishUrl(container, { containerPort: 3000, worker: '/sw.mjs' });
  const empty = await page.ask({ key: keyOf(web.url) });
  expect(empty.map((r) => r.type)).toEqual(['accept', 'head', 'end']);
  expect(empty[1]).toMatchObject({ status: 204, body: false });
  answer = 'SSH-2.0-OpenSSH_9.9\r\n';
  expect(await page.ask({ key: keyOf(web.url) })).toEqual([
    { type: 'accept' },
    { type: 'error', message: 'not an HTTP/1 response' },
  ]);
  answer = 'HTTP/1.1 999 Odd\r\nContent-Length: 2\r\n\r\nok';
  expect(await page.ask({ key: keyOf(web.url) })).toEqual([
    { type: 'accept' },
    { type: 'error', message: 'the container answered 999, which a page cannot be given' },
  ]);
  fail = true;
  expect(await page.ask({ key: keyOf(web.url) })).toEqual([
    { type: 'accept' },
    { type: 'error', message: 'container web is not running' },
  ]);
});
