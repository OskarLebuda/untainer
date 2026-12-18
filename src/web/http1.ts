// A small HTTP/1.1 client over a connection to a container (`container.connect()`), for
// published URLs. `container.fetch()` cannot serve them in full: it goes through the browser's
// `Request` and `Response`, which drop `Cookie` and `Set-Cookie` (and in Firefox the body of a
// POST). One request per connection, `Connection: close`; no pipelining and no keep-alive.
import type { Http1Request, Http1Response } from '../types/url.ts';
import type { VmSocket } from '../types/vm.ts';

/** The most bytes a response's head (status line and headers) may take. */
const MAX_HEAD = 256 * 1024;

/** Headers that belong to the connection: the client writes its own, and passes none on. */
const HOP = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** What a header's name may be made of (a token of RFC 9110). */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Bytes as a string of the same code units: a header is bytes, not always UTF-8, and the
 * browser's `Headers` takes it back the same way.
 *
 * @param bytes - The bytes.
 * @returns One character per byte.
 */
function fromBytes(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) {
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return text;
}

/**
 * A string as bytes, one per character: what `fromBytes()` undoes.
 *
 * @param text - The string.
 * @returns The bytes.
 * @throws {Error} When a character does not fit a byte.
 */
function toBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code > 255) throw new Error('a header has a character that is not a byte');
    bytes[at] = code;
  }
  return bytes;
}

/** Reads a connection by lines and by byte counts, keeping what came ahead of what was asked. */
class Buffered {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #pending: Uint8Array = new Uint8Array(0);
  #ended = false;

  /**
   * Start reading a stream.
   *
   * @param stream - The connection's readable side.
   * @returns The reader.
   */
  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  /**
   * Read more from the connection into the pending bytes.
   *
   * @returns False when the connection has ended.
   */
  async #more(): Promise<boolean> {
    if (this.#ended) return false;
    const part = await this.#reader.read();
    if (part.done) {
      this.#ended = true;
      return false;
    }
    const joined = new Uint8Array(this.#pending.length + part.value.length);
    joined.set(this.#pending);
    joined.set(part.value, this.#pending.length);
    this.#pending = joined;
    return true;
  }

  /**
   * Read one line, without its line end (CRLF, or a bare LF).
   *
   * @param limit - The most bytes the line may take.
   * @returns The line, or undefined when the connection ended before a whole one.
   * @throws {Error} When the line is longer than `limit`.
   */
  async line(limit: number): Promise<string | undefined> {
    let from = 0;
    for (;;) {
      const end = this.#pending.indexOf(10, from);
      if (end >= 0) {
        const line = this.#pending.subarray(
          0,
          end > 0 && this.#pending[end - 1] === 13 ? end - 1 : end,
        );
        this.#pending = this.#pending.subarray(end + 1);
        return fromBytes(line);
      }
      from = this.#pending.length;
      if (from > limit) throw new Error('the response has a line that is too long');
      if (!(await this.#more())) return undefined;
    }
  }

  /**
   * Read some bytes: what is pending, or what comes next.
   *
   * @param max - The most bytes to give.
   * @returns At least one byte, or undefined when the connection has ended.
   */
  async take(max: number): Promise<Uint8Array | undefined> {
    if (!this.#pending.length && !(await this.#more())) return undefined;
    const bytes = this.#pending.subarray(0, max);
    this.#pending = this.#pending.subarray(bytes.length);
    return bytes;
  }

  /**
   * Stop reading.
   *
   * @returns A promise that settles once the stream is cancelled.
   */
  async cancel(): Promise<void> {
    this.#ended = true;
    await this.#reader.cancel().catch(() => {});
  }
}

/**
 * The bytes of a request: its line, its headers and its body.
 *
 * @param request - The request.
 * @returns What to write to the connection.
 * @throws {Error} When the method, the path or a header cannot be written as HTTP/1.1.
 */
export function encodeRequest(request: Http1Request): Uint8Array {
  if (!TOKEN.test(request.method)) throw new Error(`not a method: ${request.method}`);
  if (/[\s\0]/.test(request.path) || !request.path.startsWith('/')) {
    throw new Error('not a path for a request line');
  }
  const bodyless = request.method === 'GET' || request.method === 'HEAD';
  const lines = [`${request.method} ${request.path} HTTP/1.1`, `Host: ${request.host}`];
  for (const [name, value] of request.headers) {
    if (HOP.has(name.toLowerCase())) continue;
    if (!TOKEN.test(name) || /[\r\n\0]/.test(value)) throw new Error(`not a header: ${name}`);
    lines.push(`${name}: ${value}`);
  }
  if (request.body || !bodyless) lines.push(`Content-Length: ${request.body?.byteLength ?? 0}`);
  lines.push('Connection: close', '', '');
  const head = toBytes(lines.join('\r\n'));
  if (!request.body) return head;
  const bytes = new Uint8Array(head.length + request.body.byteLength);
  bytes.set(head);
  bytes.set(new Uint8Array(request.body), head.length);
  return bytes;
}

/**
 * Read a response's head: the status line and the headers, past any interim (1xx) responses.
 *
 * @param input - The connection.
 * @returns The status, its text and every header, names in lower case.
 * @throws {Error} When the connection ends first or what came is not an HTTP/1 response.
 */
async function readHead(
  input: Buffered,
): Promise<{ status: number; statusText: string; headers: Array<[string, string]> }> {
  for (let left = MAX_HEAD; ;) {
    const first = await input.line(left);
    if (first === undefined) throw new Error('the connection closed before a response');
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(first);
    if (!match) throw new Error('not an HTTP/1 response');
    left -= first.length;
    const headers: Array<[string, string]> = [];
    for (;;) {
      const line = await input.line(left);
      if (line === undefined) throw new Error('the connection closed inside the headers');
      if (line === '') break;
      left -= line.length;
      const colon = line.indexOf(':');
      if (colon < 1) throw new Error('not an HTTP/1 header');
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      // what the browser's Headers would refuse is left out, not passed on to fail there
      if (TOKEN.test(name) && !/[\r\0]/.test(value)) headers.push([name, value]);
    }
    const status = Number(match[1]);
    // 100 Continue and the like: the response proper follows
    if (status >= 200 || status === 101) return { status, statusText: match[2] ?? '', headers };
  }
}

/**
 * A response's body as a stream, by how the response frames it.
 *
 * @param input - The connection, right after the head.
 * @param framing - `chunked`, a number of bytes, or `close` for all that comes.
 * @param done - Called once, when the body ended, failed or was cancelled.
 * @returns The body's bytes, without the framing.
 */
function readBody(
  input: Buffered,
  framing: 'chunked' | 'close' | number,
  done: () => void,
): ReadableStream<Uint8Array> {
  // bytes left of the body (a length) or of the chunk under way (chunked)
  let left = typeof framing === 'number' ? framing : 0;
  /**
   * Read the next part of a chunked body: the size line when a chunk begins, then its bytes.
   *
   * @returns The bytes, or undefined after the last chunk and its trailers.
   * @throws {Error} When the framing is not valid or the connection ends inside it.
   */
  const chunked = async (): Promise<Uint8Array | undefined> => {
    if (left === 0) {
      const size = await input.line(1024);
      const bytes = size === undefined ? Number.NaN : Number.parseInt(size, 16);
      if (!/^[0-9a-fA-F]+/.test(size ?? '') || !Number.isSafeInteger(bytes)) {
        throw new Error('the response has a chunk without a size');
      }
      if (bytes === 0) {
        // the trailers, to the empty line
        for (let line = await input.line(MAX_HEAD); line; line = await input.line(MAX_HEAD));
        return undefined;
      }
      left = bytes;
    }
    const part = await input.take(left);
    if (!part) throw new Error('the connection closed inside the body');
    left -= part.length;
    // the line end after a chunk's bytes
    if (left === 0 && (await input.line(2)) !== '')
      throw new Error('the response has a chunk that does not end');
    return part;
  };
  /**
   * Read the next part of a body of a known length, or of one that ends with the connection.
   *
   * @returns The bytes, or undefined at the end.
   * @throws {Error} When the connection ends before the length is reached.
   */
  const plain = async (): Promise<Uint8Array | undefined> => {
    if (framing !== 'close' && left === 0) return undefined;
    const part = await input.take(framing === 'close' ? Number.MAX_SAFE_INTEGER : left);
    if (!part && framing !== 'close') throw new Error('the connection closed inside the body');
    if (part) left -= part.length;
    return part;
  };
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const part = await (framing === 'chunked' ? chunked() : plain());
        if (part) controller.enqueue(part);
        // a body of a known length ends with its last byte: nothing more is waited for
        if (part && !(typeof framing === 'number' && left === 0)) return;
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      done();
    },
    cancel: () => done(),
  });
}

/**
 * Send one request over a connection and read its response. The connection is closed when the
 * body has been read (or cancelled), when the response has none, or when `signal` aborts.
 *
 * @param socket - A connection to the server, used for this request alone.
 * @param request - The request.
 * @param signal - Ends the request and closes the connection.
 * @returns The response: its headers as sent, and its body as it arrives.
 * @throws {Error} When the request cannot be written, the connection ends early or the answer is
 *   not HTTP/1.
 */
export async function exchange(
  socket: VmSocket,
  request: Http1Request,
  signal?: AbortSignal,
): Promise<Http1Response> {
  const input = new Buffered(socket.readable);
  let closed = false;
  /**
   * Close the connection, once.
   *
   * @returns Nothing.
   */
  const close = (): void => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', close);
    void input.cancel();
    socket.close();
  };
  signal?.addEventListener('abort', close);
  try {
    signal?.throwIfAborted();
    const writer = socket.writable.getWriter();
    await writer.write(encodeRequest(request));
    writer.releaseLock();
    const head = await readHead(input);
    /**
     * The value of a header of the response.
     *
     * @param name - The header's name, in lower case.
     * @returns The first value, or undefined.
     */
    const header = (name: string) => head.headers.find(([n]) => n === name)?.[1];
    const length = header('content-length');
    const framing = /\bchunked\b/i.test(header('transfer-encoding') ?? '')
      ? 'chunked'
      : length !== undefined && /^\d+$/.test(length)
        ? Number(length)
        : 'close';
    const empty =
      request.method === 'HEAD' || head.status < 200 || head.status === 204 || head.status === 304;
    const headers = head.headers.filter(([name]) => !HOP.has(name) || name === 'content-length');
    if (empty || framing === 0) {
      close();
      return { ...head, headers };
    }
    return {
      ...head,
      // a chunked body's length is not known ahead; whatever the header said does not hold
      headers: framing === 'chunked' ? headers.filter(([n]) => n !== 'content-length') : headers,
      body: readBody(input, framing, close),
    };
  } catch (error) {
    close();
    throw signal?.aborted ? (signal.reason as Error) : error;
  }
}
