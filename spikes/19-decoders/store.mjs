// Only the OPFS store comparison of decoders.mjs.
//   node spikes/19-decoders/store.mjs [chromium|firefox|webkit]
import { chromium, firefox, webkit } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';

const kind = process.argv[2] ?? 'chromium';
const server = await serve();
const browser = await { chromium, firefox, webkit }[kind].launch(kind === 'chromium' ? { channel: 'chrome', headless: true } : { headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => console.log('[page]', m.text()));
page.on('crash', () => console.log('[crash]'));
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/19-decoders/page.html`);
await page.waitForFunction(() => window.ready);
const runs = [];
for (let i = 0; i < 2; i++) runs.push(await page.evaluate(() => window.opfs()));
console.log(JSON.stringify({ browser: `${kind} ${browser.version()}`, runs }, null, 1));
await browser.close();
server.close();
