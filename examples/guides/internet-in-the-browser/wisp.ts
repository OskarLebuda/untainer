import { createServer } from 'node:http';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';

// the pages that may use this server: without the check, any page can
const pages = (process.env.PAGES ?? 'http://localhost:5173').split(',');

// what a container reaches through it: the npm registry over TLS, and nothing else
wisp.options.hostname_whitelist = [/^registry\.npmjs\.org$/];
wisp.options.port_whitelist = [443];

const server = createServer((_, res) => res.writeHead(404).end());
server.on('upgrade', (req, socket, head) => {
  if (pages.includes(req.headers.origin ?? '')) wisp.routeRequest(req, socket, head);
  else socket.destroy();
});
server.listen(Number(process.env.PORT ?? 5001), '127.0.0.1', () => console.log('wisp: ready'));
