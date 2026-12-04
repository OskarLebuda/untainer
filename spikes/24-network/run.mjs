// Cold starts of a published image over the real network, in Chrome (headless), each in a fresh
// browser (empty HTTP cache, empty OPFS): time from loadImage to ready, and what was fetched from
// the image's host. The page and untainer come from a local server; only the image is remote.
//   node spikes/24-network/run.mjs <reference> [noboot] [runs=3]
//   node spikes/24-network/run.mjs jsdelivr:OskarLebuda/untainer-images/node-24-alpine#node-24-alpine-35fb96518a92
import { chromium } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';

const [ref, ...rest] = process.argv.slice(2);
const noBoot = rest.includes('noboot');
const runs = Number(rest.find((a) => a.startsWith('runs='))?.slice(5) ?? 3);
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
try {
  for (let i = 1; i <= runs; i++) {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const page = await browser.newPage();
      let requests = 0;
      let bytes = 0;
      const sizes = [];
      const failures = [];
      page.on('requestfailed', (r) => failures.push(`${r.failure()?.errorText} ${r.url().split('/').pop()}`));
      page.on('response', (r) => {
        if (r.status() >= 400) failures.push(`HTTP ${r.status()} ${r.url().split('/').pop()}`);
      });
      page.on('console', (m) => {
        if (m.type() === 'error') failures.push(`console: ${m.text().slice(0, 160)} (${m.location().url})`);
      });
      page.on('requestfinished', (r) => {
        const host = new URL(r.url()).host;
        if (host.startsWith('127.0.0.1')) return;
        requests++;
        sizes.push(r.sizes().then((s) => (bytes += s.responseBodySize)).catch(() => {}));
      });
      await page.goto(`${base}/spikes/24-network/page.html?ref=${encodeURIComponent(ref)}${noBoot ? '&noboot=1' : ''}`);
      await page.waitForFunction(() => window.ready);
      const result = await page.evaluate(() => window.run()).catch((e) => ({ error: e.message.split('\n')[0] }));
      await Promise.all(sizes);
      console.log(JSON.stringify({ run: i, ref, noBoot, ...result, requests, MB: +(bytes / 1e6).toFixed(1), failures: failures.slice(0, 8), failed: failures.length }));
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}
