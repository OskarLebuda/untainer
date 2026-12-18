// The wisp network: the guest's connections over one WebSocket to a server that makes them.
import type { WispNet } from '../types/net.ts';

/**
 * A network for the guest through a wisp server: its TCP connections and UDP flows go over one
 * WebSocket to the server, which makes them from where it runs. It is the way out for a
 * container in a browser, where a page cannot open sockets (on Node there is
 * `directBackend()`). It is unkernel's wisp network as a spec, so the VM stays in a worker.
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
 *   page: a browser refuses `ws://` there). Of several, unkernel uses the one that answers
 *   first.
 * @returns The network, for `createRuntime({ net })`.
 */
export function wispBackend(servers: string | string[]): WispNet {
  return { kind: 'net', backend: { kind: 'wisp', servers } };
}
