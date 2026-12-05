// The README's browser code (browser.ts) in Chromium, loaded from an installed untainer: a static
// server for the page, node_modules/untainer and node_modules/unkernel, and an import map. Run in
// the project that installed the tarball (tools/tarball-check.sh). Prints the page's text.
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright-core';

const mounts = { untainer: 'node_modules/untainer', unkernel: 'node_modules/unkernel', app: '.' };
const page = `<!doctype html>
<script type="importmap">
  { "imports": { "untainer": "/untainer/dist/web.mjs", "unkernel": "/unkernel/dist/web.mjs" } }
</script>
<script type="module">
  import('/app/browser.ts').then(() => (window.done = 'ok'), (e) => (window.done = String(e)));
</script>`;
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  const [, top, ...rest] = path.split('/');
  const file = mounts[top] && join(mounts[top], normalize(rest.join('/')));
  try {
    if (!statSync(file).isFile()) throw new Error();
  } catch {
    return res.writeHead(404).end();
  }
  const ext = extname(file);
  const type = ['.mjs', '.js', '.ts'].includes(ext)
    ? 'text/javascript'
    : ext === '.wasm'
      ? 'application/wasm'
      : 'application/octet-stream';
  res.writeHead(200, { 'content-type': type }).end(readFileSync(file));
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch();
const tab = await browser.newPage();
await tab.goto(`http://127.0.0.1:${server.address().port}/`);
await tab.waitForFunction(() => window.done, null, { timeout: 300_000 });
console.log(
  `browser.ts: ${await tab.evaluate(() => window.done)}, page text: ${JSON.stringify(await tab.evaluate(() => document.body.textContent))}`,
);
await browser.close();
server.close();
