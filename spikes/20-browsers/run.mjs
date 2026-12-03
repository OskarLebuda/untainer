// node spikes/20-browsers/run.mjs <chrome|firefox|webkit> [inline]
import { chromium, firefox, webkit } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';

const kind = process.argv[2] ?? 'chrome';
const server = await serve();
const browser =
  kind === 'chrome' ? await chromium.launch({ channel: 'chrome', headless: true }) : await { firefox, webkit }[kind].launch({ headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text().slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/20-browsers/page.html`);
await page.waitForFunction(() => window.ready, null, { timeout: 30_000 }).catch(() => console.log('page never became ready'));
const result = await page.evaluate((w) => window.smoke(w), process.argv[3] !== 'inline').catch((e) => ({ evaluateError: e.message.slice(0, 500) }));
console.log(JSON.stringify({ browser: `${kind} ${browser.version()}`, ...result }, null, 1));
await browser.close();
server.close();
