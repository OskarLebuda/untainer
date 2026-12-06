import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import type { TestServer } from './types.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

/**
 * Serve what the browser tests need, cross-origin isolated (COOP and COEP, so that the page has
 * SharedArrayBuffer and can run the VM in a worker): `/pkg/` the package (its packed `dist/` and
 * `guest/`), `/unkernel/` unkernel's `dist/`, `/image/` an image directory, `/warm/` another
 * (optional), `/test/` the test page. Byte ranges are supported.
 *
 * @param roots - The package directory, unkernel's dist directory, the image directory, and the
 *   directory of the test page.
 * @param roots.pkg - The package directory.
 * @param roots.unkernel - unkernel's `dist/`.
 * @param roots.image - The image directory.
 * @param roots.test - The test page's directory.
 * @param roots.warm - Another image directory, served at `/warm/` (optional).
 * @returns The running server.
 */
export async function serveForBrowser(roots: {
  pkg: string;
  unkernel: string;
  image: string;
  test: string;
  warm?: string;
}): Promise<TestServer> {
  const imageRequests: string[] = [];
  let damaged: string | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const [, top, ...rest] = url.pathname.split('/');
    const root = {
      pkg: roots.pkg,
      unkernel: roots.unkernel,
      image: roots.image,
      test: roots.test,
      warm: roots.warm,
    }[top!];
    const path = root && join(root, normalize(decodeURIComponent(rest.join('/'))));
    if (top === 'image' || top === 'warm') imageRequests.push(url.pathname);
    let size: number;
    try {
      size = statSync(path!).size;
      if (!statSync(path!).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    let body: Uint8Array = readFileSync(path!);
    // with a damaged chunk, no boot bundle: the reader falls back to the chunk's own (damaged) file
    if (damaged && url.pathname.includes('/boot/')) {
      res.writeHead(404).end();
      return;
    }
    if (damaged && url.pathname.endsWith(`/${damaged}.zst`)) {
      body = body.slice();
      body[body.length - 8]! ^= 0xff;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(range ? 206 : 200, {
      'content-type': TYPES[extname(path!)] ?? 'application/octet-stream',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    res.end(body.subarray(start, end + 1));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    imageRequests,
    reset(hash) {
      imageRequests.length = 0;
      damaged = hash;
    },
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}
