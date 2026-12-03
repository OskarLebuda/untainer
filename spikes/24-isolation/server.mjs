// A static server of the repository with a choice of isolation headers:
//   none: no COOP/COEP; corp: COOP same-origin + COEP require-corp;
//   credentialless: COOP same-origin + COEP credentialless.
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };

export function serve(mode) {
  const server = createServer((req, res) => {
    const path = join(ROOT, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    try {
      if (!statSync(path).isFile()) throw new Error();
    } catch {
      res.writeHead(404).end();
      return;
    }
    const headers = { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' };
    if (mode !== 'none') {
      headers['cross-origin-opener-policy'] = 'same-origin';
      headers['cross-origin-embedder-policy'] = mode === 'corp' ? 'require-corp' : 'credentialless';
    }
    res.writeHead(200, headers);
    createReadStream(path).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}
