// Lighthouse (mobile) of the built landing page, in Playwright's container (its Chromium), so
// nothing is installed on the machine. Needs Docker. Writes site/lighthouse/<accent>.json.
//   node site/lighthouse.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';

const site = new URL('./', import.meta.url).pathname;
mkdirSync(`${site}lighthouse`, { recursive: true });
const script = `set -e
npm i -g lighthouse@12.8.2 >/dev/null 2>&1
GZIP=1 node -e "
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib');
const root = '/site/.output/public';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain' };
http.createServer((q, s) => {
  let p = path.join(root, decodeURIComponent(new URL(q.url, 'http://x').pathname));
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
  if (!fs.existsSync(p)) { s.writeHead(404).end(); return; }
  // gzip, as every static host compresses
  const gzip = process.env.GZIP === '1' && /gzip/.test(q.headers['accept-encoding'] || '');
  s.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream', ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
  (gzip ? fs.createReadStream(p).pipe(zlib.createGzip()) : fs.createReadStream(p)).pipe(s);
}).listen(8080);
" &
sleep 1
export CHROME_PATH=$(ls -d /ms-playwright/chromium-*/chrome-linux*/chrome | head -1)
for accent in coral mint; do
  lighthouse "http://127.0.0.1:8080/?accent=$accent" --quiet --only-categories=performance,accessibility --chrome-flags="--headless=new --no-sandbox" --output=json --output-path=/site/lighthouse/$accent.json
done`;
execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '-v',
    `${site}:/site`,
    'mcr.microsoft.com/playwright:v1.65.2-noble',
    'bash',
    '-c',
    script,
  ],
  { stdio: 'inherit' },
);
for (const accent of ['coral', 'mint']) {
  const r = JSON.parse(readFileSync(`${site}lighthouse/${accent}.json`, 'utf8'));
  const a = r.audits;
  console.log(
    JSON.stringify({
      accent,
      performance: Math.round(r.categories.performance.score * 100),
      accessibility: Math.round(r.categories.accessibility.score * 100),
      fcpMs: Math.round(a['first-contentful-paint'].numericValue),
      lcpMs: Math.round(a['largest-contentful-paint'].numericValue),
      tbtMs: Math.round(a['total-blocking-time'].numericValue),
      cls: a['cumulative-layout-shift'].numericValue,
      totalKB: Math.round(a['total-byte-weight'].numericValue / 1024),
      renderBlocking: (a['render-blocking-resources']?.details?.items ?? []).map(
        (i: { url: string; wastedMs: number; totalBytes: number }) =>
          `${i.url.replace('http://127.0.0.1:8080', '')} ${Math.round(i.totalBytes / 1024)} KB ${Math.round(i.wastedMs)} ms`,
      ),
      largest: (a['network-requests']?.details?.items ?? [])
        .toSorted(
          (x: { transferSize: number }, y: { transferSize: number }) =>
            y.transferSize - x.transferSize,
        )
        .slice(0, 6)
        .map(
          (i: { url: string; transferSize: number; resourceSize: number }) =>
            `${i.url.replace('http://127.0.0.1:8080', '')} ${Math.round(i.transferSize / 1024)}/${Math.round(i.resourceSize / 1024)} KB`,
        ),
      byType: Object.fromEntries(
        (a['resource-summary']?.details?.items ?? []).map(
          (i: { resourceType: string; transferSize: number }) => [
            i.resourceType,
            Math.round(i.transferSize / 1024),
          ],
        ),
      ),
    }),
  );
}
