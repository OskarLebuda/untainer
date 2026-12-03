import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { serveDirectory } from '../../packages/untainer/src/cli/serve.ts';
const server = await serveDirectory(process.argv[2], { port: 0, host: '127.0.0.1' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'networkidle' });
const r = await page.evaluate(() => {
  const res = performance.getEntriesByType('resource');
  const by = {};
  for (const e of res) { const t = e.initiatorType === 'script' || e.name.endsWith('.js') || e.name.endsWith('.mjs') ? 'js' : e.name.endsWith('.css') ? 'css' : e.initiatorType; by[t] = (by[t] ?? 0) + (e.encodedBodySize || 0); }
  const nav = performance.getEntriesByType('navigation')[0];
  return { requests: res.length, bytesByType: by, html: nav.encodedBodySize };
});
console.log(JSON.stringify(r));
await browser.close(); server.close();
