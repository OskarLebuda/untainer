// Screenshots of the built site's landing page: both accents, at 390 and 1440 px, in undocs'
// dark and light mode. Written to site/screenshots/. Run after `pnpm build`.
//   node site/screenshots.ts
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { serveDirectory } from '../packages/untainer/src/cli/serve.ts';

const out = new URL('./screenshots/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const server = await serveDirectory(new URL('./.output/public/', import.meta.url).pathname, {
  port: 0,
  host: '127.0.0.1',
});
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const accent of ['coral', 'mint']) {
    for (const mode of ['dark', 'light']) {
      for (const [width, height] of [
        [390, 844],
        [1440, 900],
      ] as const) {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
        // undocs keeps the visitor's colour mode in localStorage
        await page.addInitScript((m) => localStorage.setItem('undocs-color-mode', m), mode);
        await page.goto(`${base}/?accent=${accent}`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(300);
        const file = `${out}landing-${accent}-${mode}-${width}.png`;
        await page.screenshot({ path: file, fullPage: true });
        console.log(file.slice(out.length));
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
