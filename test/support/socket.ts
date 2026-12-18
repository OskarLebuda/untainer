// A connection to a server that is a function: for the HTTP/1.1 client and published URLs.
import type { VmSocket } from '../../src/types/vm.ts';
import type { FakeSocket } from './types.ts';

/**
 * A connection whose other end answers the first write with fixed parts, then ends.
 *
 * @param answer - What the server sends for what it was sent: the parts arrive one at a time.
 * @returns The connection, what was written to it, and whether it was closed.
 */
export function fakeSocket(answer: (sent: string) => Array<string | Uint8Array>): FakeSocket {
  const state = { sent: '', closed: false };
  let server: ReadableStreamDefaultController<Uint8Array>;
  const socket: VmSocket = {
    readable: new ReadableStream<Uint8Array>({ start: (controller) => void (server = controller) }),
    writable: new WritableStream<Uint8Array>({
      write: (bytes) => {
        const first = state.sent === '';
        state.sent += String.fromCharCode(...bytes);
        if (!first) return;
        for (const part of answer(state.sent)) {
          server.enqueue(typeof part === 'string' ? new TextEncoder().encode(part) : part);
        }
        server.close();
      },
    }),
    close: () => void (state.closed = true),
  };
  return { socket, state };
}
