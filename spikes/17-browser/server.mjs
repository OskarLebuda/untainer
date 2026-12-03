// A static server for the browser spikes: the repository root, cross-origin isolated (COOP and
// COEP), so that the page has SharedArrayBuffer and unkernel can run its kernel in a worker.
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const TYPES = {
  '.html': 'text/html',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

export function serve(port = 0) {
  const server = createServer((req, res) => {
    const path = join(ROOT, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    let size;
    try {
      const st = statSync(path);
      if (!st.isFile()) throw new Error();
      size = st.size;
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'content-length': size,
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'no-store',
    });
    createReadStream(path).pipe(res);
  });
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok(server)));
}
