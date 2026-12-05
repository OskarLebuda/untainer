// What a container reaches on the host's network: without `net` (the default) and with
// `net: directBackend()`. The host listens on 127.0.0.1 and on all addresses; the guest tries
// them by 127.0.0.1, the gateway 10.0.2.2 and the host's LAN address.
//   node spikes/31-security/network.ts
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { directBackend } from 'unkernel/node';
import { createRuntime } from '../../packages/untainer/src/node.ts';
import { helloImage } from '../../packages/untainer/test/support/images.ts';

/**
 * A server that answers every connection with `token` and counts them.
 *
 * @param host - The address to listen on.
 * @param token - What it says.
 * @returns Its port and its count.
 */
async function server(host: string, token: string): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const s = createServer((socket) => {
    hits++;
    socket.end(`HTTP/1.0 200 OK\r\n\r\n${token}\n`);
  });
  await new Promise<void>((resolve) => s.listen(0, host, resolve));
  s.unref();
  return { port: (s.address() as { port: number }).port, hits: () => hits };
}

const lan = Object.values(networkInterfaces())
  .flat()
  .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
const loop = await server('127.0.0.1', 'host-loopback');
const all = await server('0.0.0.0', 'host-all');
const targets = [
  ['127.0.0.1', loop.port, 'host loopback port, by 127.0.0.1'],
  ['10.0.2.2', loop.port, 'host loopback port, by the gateway'],
  ...(lan ? [[lan, loop.port, 'host loopback port, by the LAN address'], [lan, all.port, 'all-address port, by the LAN address']] : []),
] as const;
for (const net of [undefined, directBackend()]) {
  const rt = await createRuntime({ images: [await helloImage()], ...(net ? { net } : {}) });
  const c = await rt.run('hello', { cmd: ['/bin/sleep', '1000'] });
  const ifaces = await c.exec('/bin/sh', ['-c', "cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d ' ' | tr '\\n' ' '"]);
  console.log(JSON.stringify({ net: net ? 'directBackend()' : 'none', interfaces: ifaces.stdout.trim() }));
  for (const [host, port, what] of targets) {
    const r = await c.exec('/bin/sh', ['-c', `wget -T 5 -qO- http://${host}:${port}/ 2>&1`]);
    console.log(JSON.stringify({ net: net ? 'directBackend()' : 'none', what, exitCode: r.exitCode, out: r.stdout.trim().slice(0, 80) }));
  }
  await rt.shutdown();
}
console.log(JSON.stringify({ hostConnections: { loopback: loop.hits(), all: all.hits() }, lan: lan ? 'found' : 'none' }));
