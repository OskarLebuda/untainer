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

// LATENCY_MS: a delay before every answer, to stand in for a network (a simulation, labelled so)
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 0);

export function serve(port = 0, { onPost } = {}) {
  const server = createServer(async (req, res) => {
    if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
    // a page that runs on its own (Safari, without WebDriver) posts its result here
    if (req.method === 'POST' && onPost) {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.writeHead(204).end();
        onPost(req.url, body);
      });
      return;
    }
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
    // byte ranges, for unkernel's HTTP disks
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range ? (range[2] ? Math.min(Number(range[2]), size - 1) : size - 1) : size - 1;
    res.writeHead(range ? 206 : 200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    // what the server itself sent, counted when a response has gone out whole: a second count
    // against the page's own
    res.on('finish', () => {
      sent.requests++;
      sent.bytes += end - start + 1;
      sent.byPath.push([req.url, end - start + 1]);
    });
    createReadStream(path, { start, end }).pipe(res);
  });
  const sent = { requests: 0, bytes: 0, byPath: [] };
  server.sent = sent;
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok(server)));
}
