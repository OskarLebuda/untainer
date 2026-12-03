import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.zst': 'application/zstd',
};

/**
 * The headers `untainer serve` sends with a file:
 *
 * - `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`, always, so
 *   that pages on other origins (isolated or not) can load images from it;
 * - cache control: chunks and layer indexes are named after a hash of their content, so they are
 *   immutable; everything else, `manifest.json` first, is revalidated;
 * - with `isolate`, `Cross-Origin-Opener-Policy: same-origin` and
 *   `Cross-Origin-Embedder-Policy: require-corp`, so that its pages are cross-origin isolated.
 *   Off by default: most static hosts do not send them, and untainer does not need them.
 *
 * @param path - The file's path relative to the served directory, with `/` separators.
 * @param isolate - Send COOP and COEP.
 * @returns The headers, without the content length.
 */
export function headersFor(path: string, isolate = false): Record<string, string> {
  const immutable = /(^|\/)(chunks|layers)\//.test(path);
  return {
    'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
    ...(isolate
      ? {
          'cross-origin-opener-policy': 'same-origin',
          'cross-origin-embedder-policy': 'require-corp',
        }
      : {}),
    'cross-origin-resource-policy': 'cross-origin',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-length, content-range',
    'accept-ranges': 'bytes',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
}

/**
 * Serve a directory over HTTP for untainer: images and pages, with the headers of `headersFor()`,
 * byte ranges, and `index.html` for directories.
 *
 * @param dir - The directory.
 * @param options - Port (0: any free one), host, and whether to send COOP and COEP.
 * @returns The listening server.
 * @throws {Error} When the port cannot be bound.
 */
export async function serveDirectory(
  dir: string,
  options: { port: number; host: string; isolate?: boolean },
): Promise<Server> {
  const root = normalize(dir);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    let path = normalize(join(root, relative));
    if (path !== root && !path.startsWith(root.endsWith(sep) ? root : root + sep)) {
      res.writeHead(403).end();
      return;
    }
    let info = await stat(path).catch(() => undefined);
    if (info?.isDirectory()) {
      relative = `${relative.replace(/\/?$/, '/')}index.html`.replace(/^\//, '');
      path = join(path, 'index.html');
      info = await stat(path).catch(() => undefined);
    }
    if (!info?.isFile()) {
      res.writeHead(404, { 'access-control-allow-origin': '*' }).end('not found\n');
      return;
    }
    const headers = headersFor(relative, options.isolate);
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0;
    let end = info.size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${info.size}` }).end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${info.size}`,
      });
    } else {
      res.writeHead(200, { ...headers, 'content-length': String(info.size) });
    }
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(path, { start, end }).pipe(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  return server;
}
