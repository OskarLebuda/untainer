// What a container in a browser reaches through a wisp server: a plain HTTP server on this
// machine as "outside", and the wisp server (@mercuryworkshop/wisp-js) that leads to it.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { logging, server as wisp } from '@mercuryworkshop/wisp-js/server';
import type { Outside } from './types.ts';

/**
 * Start the outside server and a wisp server. The wisp server resolves `outside.test` and
 * `blocked.test` to this machine's loopback (which it allows, unlike its defaults) and no other
 * name; it refuses `blocked.test` by its blacklist. The outside server answers `/hello` with a
 * line and `/echo` with the request's body.
 *
 * @returns The wisp server's URL, the outside server's port, and a way to stop both.
 */
export async function serveOutside(): Promise<Outside> {
  const outside = createServer((req, res) => {
    if (req.url === '/hello') res.end('hello from outside\n');
    else if (req.url === '/echo') req.pipe(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>((ok) => outside.listen(0, '127.0.0.1', ok));
  logging.set_level(logging.NONE);
  Object.assign(wisp.options, {
    allow_loopback_ips: true,
    hostname_blacklist: [/^blocked\.test$/],
    dns_method: async (name: string) => {
      if (name === 'outside.test' || name === 'blocked.test') return '127.0.0.1';
      throw new Error(`no such name: ${name}`);
    },
  });
  const relay = createServer((_, res) => res.writeHead(404).end());
  relay.on('upgrade', (req, socket, head) => wisp.routeRequest(req, socket, head));
  await new Promise<void>((ok) => relay.listen(0, '127.0.0.1', ok));
  return {
    wisp: `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/`,
    port: (outside.address() as AddressInfo).port,
    close: async () => {
      for (const server of [relay, outside]) {
        server.closeAllConnections();
        await new Promise((ok) => server.close(ok));
      }
    },
  };
}
