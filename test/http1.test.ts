// The HTTP/1.1 client behind published URLs, against connections that answer with fixed bytes.
import { expect, test } from 'vite-plus/test';
import { encodeRequest, exchange } from '../src/web/http1.ts';
import { fakeSocket } from './support/socket.ts';

/**
 * A body's text.
 *
 * @param body - The stream.
 * @returns What it carried.
 */
const text = (body?: ReadableStream<Uint8Array>) => new Response(body).text();

test('writes the request line, the host, the headers and the length of a body', () => {
  const bytes = encodeRequest({
    method: 'POST',
    path: '/login?next=%2F',
    host: 'localhost:3000',
    headers: [
      ['content-type', 'text/plain'],
      ['cookie', 'sid=abc'],
      // the connection's own: written by the client, whatever the caller says
      ['connection', 'keep-alive'],
      ['content-length', '999'],
      ['host', 'elsewhere'],
    ],
    body: new TextEncoder().encode('posted').buffer as ArrayBuffer,
  });
  expect(new TextDecoder().decode(bytes)).toBe(
    'POST /login?next=%2F HTTP/1.1\r\nHost: localhost:3000\r\ncontent-type: text/plain\r\n' +
      'cookie: sid=abc\r\nContent-Length: 6\r\nConnection: close\r\n\r\nposted',
  );
});

test('a GET has no length, a POST without a body has one of zero', () => {
  const head = { path: '/', host: 'localhost:80', headers: [] };
  expect(new TextDecoder().decode(encodeRequest({ ...head, method: 'GET' }))).not.toContain(
    'Content-Length',
  );
  expect(new TextDecoder().decode(encodeRequest({ ...head, method: 'POST' }))).toContain(
    'Content-Length: 0\r\n',
  );
});

test('refuses what would write another line into the request', () => {
  const head = { method: 'GET', path: '/', host: 'localhost:80', headers: [] };
  expect(() => encodeRequest({ ...head, path: '/a b' })).toThrow('not a path');
  expect(() => encodeRequest({ ...head, method: 'GET /x' })).toThrow('not a method');
  expect(() => encodeRequest({ ...head, headers: [['x', 'a\r\nb: c']] })).toThrow('not a header');
  expect(() => encodeRequest({ ...head, headers: [['x y', 'a']] })).toThrow('not a header');
});

test('reads a response with a length: every header as sent, both cookies', async () => {
  const { socket, state } = fakeSocket(() => [
    'HTTP/1.1 201 Created\r\nSet-Cookie: sid=abc; Path=/; HttpOnly\r\nSet-Cookie: theme=dark\r\n',
    'X-From: container\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhel',
    'lo',
  ]);
  const response = await exchange(socket, {
    method: 'GET',
    path: '/',
    host: 'localhost:3000',
    headers: [],
  });
  expect(response.status).toBe(201);
  expect(response.statusText).toBe('Created');
  expect(response.headers).toEqual([
    ['set-cookie', 'sid=abc; Path=/; HttpOnly'],
    ['set-cookie', 'theme=dark'],
    ['x-from', 'container'],
    ['content-length', '5'],
  ]);
  expect(state.closed).toBe(false);
  expect(await text(response.body)).toBe('hello');
  expect(state.closed).toBe(true);
  expect(state.sent).toBe('GET / HTTP/1.1\r\nHost: localhost:3000\r\nConnection: close\r\n\r\n');
});

test('reads a chunked body, wherever the connection cuts it', async () => {
  const wire =
    'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n' +
    '5\r\nhello\r\n1;note=x\r\n \r\nA\r\nuntainer!!\r\n0\r\nX-Trailer: t\r\n\r\n';
  for (const size of [1, 2, 3, 7, wire.length]) {
    const parts = Array.from({ length: Math.ceil(wire.length / size) }, (_, i) =>
      wire.slice(i * size, (i + 1) * size),
    );
    const { socket, state } = fakeSocket(() => parts);
    const response = await exchange(socket, {
      method: 'GET',
      path: '/',
      host: 'localhost:80',
      headers: [],
    });
    expect(response.headers).toEqual([['content-type', 'text/plain']]);
    expect(await text(response.body)).toBe('hello untainer!!');
    expect(state.closed).toBe(true);
  }
});

test('reads a body without a length to the end of the connection', async () => {
  const { socket } = fakeSocket(() => ['HTTP/1.0 200 OK\r\n\r\nall ', 'of it']);
  const response = await exchange(socket, {
    method: 'GET',
    path: '/',
    host: 'localhost:80',
    headers: [],
  });
  expect(await text(response.body)).toBe('all of it');
});

test('no body for a HEAD, a 204, a 304 and a length of zero; the connection is closed at once', async () => {
  const cases: Array<[string, string]> = [
    ['HEAD', 'HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n'],
    ['GET', 'HTTP/1.1 204 No Content\r\n\r\n'],
    ['GET', 'HTTP/1.1 304 Not Modified\r\nETag: "a"\r\n\r\n'],
    ['GET', 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'],
  ];
  for (const [method, wire] of cases) {
    const { socket, state } = fakeSocket(() => [wire]);
    const response = await exchange(socket, {
      method,
      path: '/',
      host: 'localhost:80',
      headers: [],
    });
    expect(response.body).toBeUndefined();
    expect(state.closed).toBe(true);
  }
});

test('skips an interim response', async () => {
  const { socket } = fakeSocket(() => [
    'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok',
  ]);
  const response = await exchange(socket, {
    method: 'POST',
    path: '/',
    host: 'localhost:80',
    headers: [],
  });
  expect(response.status).toBe(200);
  expect(await text(response.body)).toBe('ok');
});

test('a header keeps its bytes', async () => {
  const { socket } = fakeSocket(() => [
    new Uint8Array([
      ...new TextEncoder().encode('HTTP/1.1 200 OK\r\nX-Name: '),
      0xe9,
      13,
      10,
      13,
      10,
    ]),
  ]);
  const response = await exchange(socket, {
    method: 'HEAD',
    path: '/',
    host: 'localhost:80',
    headers: [],
  });
  expect(response.headers).toEqual([['x-name', '\u00e9']]);
});

test('leaves out a header the browser would refuse', async () => {
  const { socket } = fakeSocket(() => [
    'HTTP/1.1 200 OK\r\nX Odd: 1\r\nX-Cr: a\rb\r\nX-Fine: yes\r\nContent-Length: 0\r\n\r\n',
  ]);
  const response = await exchange(socket, {
    method: 'GET',
    path: '/',
    host: 'localhost:80',
    headers: [],
  });
  expect(response.headers).toEqual([
    ['x-fine', 'yes'],
    ['content-length', '0'],
  ]);
});

test('fails when the answer is not HTTP, ends early, or is cut inside its body', async () => {
  const request = { method: 'GET', path: '/', host: 'localhost:80', headers: [] };
  /**
   * What exchange() does with an answer.
   *
   * @param parts - The answer.
   * @returns The exchange.
   */
  const ask = (parts: string[]) => {
    const fake = fakeSocket(() => parts);
    return { ...fake, response: exchange(fake.socket, request) };
  };
  const nothing = ask([]);
  await expect(nothing.response).rejects.toThrow('closed before a response');
  expect(nothing.state.closed).toBe(true);
  await expect(ask(['SSH-2.0-OpenSSH\r\n']).response).rejects.toThrow('not an HTTP/1 response');
  await expect(ask(['HTTP/1.1 200 OK\r\nX: 1\r\n']).response).rejects.toThrow(
    'closed inside the headers',
  );
  const cut = await ask(['HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf']).response;
  await expect(text(cut.body)).rejects.toThrow('closed inside the body');
  const chunk = await ask(['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n']).response;
  await expect(text(chunk.body)).rejects.toThrow('chunk without a size');
});

test('an abort closes the connection and fails with its reason', async () => {
  const abort = new AbortController();
  // a server that never answers
  const socket = {
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>(),
    closed: false,
    close() {
      this.closed = true;
    },
  };
  const response = exchange(
    socket,
    { method: 'GET', path: '/', host: 'localhost:80', headers: [] },
    abort.signal,
  );
  abort.abort(new Error('gone'));
  await expect(response).rejects.toThrow('gone');
  expect(socket.closed).toBe(true);
});
