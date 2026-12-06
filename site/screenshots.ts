// Screenshots of the built site at 390 and 1440 px: the landing page, a documentation page and
// the demo. Written to site/screenshots/. Run after
// `VITE_DEMO_IMAGE=/images/node-24-alpine/ pnpm build` (with site/scripts/demo-image.ts done).
//   node site/screenshots.ts
import { mkdirSync } from 'node:fs';
import { chromium, type Page } from 'playwright-core';
import { serveDirectory } from '../packages/untainer/src/cli/serve.ts';

const out = new URL('./screenshots/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const server = await serveDirectory(new URL('./.output/public/', import.meta.url).pathname, {
  port: 0,
  host: '127.0.0.1',
});
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true });

/**
 * Scroll through the whole page and back to its top, so that every section has made its
 * entrance (they appear as they scroll into view) before a full-page screenshot.
 *
 * @param page - The page.
 * @returns A promise that settles once the page is back at its top.
 */
async function scrollThrough(page: Page): Promise<void> {
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y < height; y += 400) {
    await page.evaluate((top) => scrollTo(0, top), y);
    await page.waitForTimeout(120);
  }
  // the longest entrance is the start's bar, which fills in the time the start took
  await page.waitForTimeout(2500);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(300);
}

try {
  for (const [width, height] of [
    [390, 844],
    [1440, 900],
  ] as const) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(300);
    // on a wide screen the demo starts by itself: wait for it to end, where it can run
    if (width >= 1024)
      await page.waitForSelector('.terminal .output', { timeout: 15_000 }).catch(() => {});
    await scrollThrough(page);
    await page.screenshot({ path: `${out}landing-${width}.png`, fullPage: true });
    console.log(`landing-${width}.png`);
    // the documentation's first page, as far as the first screen shows it
    await page.goto(`${base}/guide`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}docs-${width}.png` });
    console.log(`docs-${width}.png`);
    await page.close();
  }
  // the demo: a live run at 1440 px (it starts by itself there), a recording at 390 px (a tap)
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    await page.goto(`${base}/?autostart`);
    await page.waitForFunction(
      () => (window as unknown as { __untainerTrace?: unknown }).__untainerTrace,
      null,
      {
        timeout: 300_000,
      },
    );
    await scrollThrough(page);
    await page.screenshot({ path: `${out}demo-live-1440.png`, fullPage: true });
    console.log('demo-live-1440.png');
    await page.close();
  }
  {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      hasTouch: true,
      isMobile: true,
    });
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${out}demo-idle-390.png` });
    console.log('demo-idle-390.png');
    await page.getByRole('button', { name: /Replay a recording/ }).tap();
    await page.waitForFunction(() => document.querySelector('.output'), null, { timeout: 60_000 });
    await scrollThrough(page);
    await page.screenshot({ path: `${out}demo-recording-390.png`, fullPage: true });
    console.log('demo-recording-390.png');
    await page.close();
  }
  // an image that cannot be downloaded: the recording plays, with a line that says why
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await page.route(/\/manifest\.json$/, (route) => route.fulfill({ status: 404, body: 'no' }));
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Run it here/ }).tap();
    await page.waitForSelector('.terminal .output', { timeout: 60_000 });
    await page.locator('.terminal').screenshot({ path: `${out}demo-fallback-390.png` });
    console.log('demo-fallback-390.png');
    await page.close();
  }
  // a browser without JSPI: no live run, only the recording, and nothing below moves
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      delete (WebAssembly as { Suspending?: unknown }).Suspending;
    });
    await page.goto(`${base}/`, { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${out}demo-nojspi-390.png` });
    console.log('demo-nojspi-390.png');
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
