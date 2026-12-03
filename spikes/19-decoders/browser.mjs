// Run the decoder comparison in a browser (default: the installed Chrome, headless).
//   node spikes/19-decoders/browser.mjs [chromium|firefox|webkit] [decoders,...] [page,worker,worker+transfer]
import { chromium, firefox, webkit } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';

const kind = process.argv[2] ?? 'chromium';
const server = await serve();
const browser = await { chromium, firefox, webkit }[kind].launch(kind === 'chromium' ? { channel: 'chrome', headless: true } : { headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/19-decoders/page.html`);
await page.waitForFunction(() => window.ready);
const formats = await page.evaluate(() => window.formats);
const all = ['fzstd', 'zstddec', ...formats.map((f) => `native:${f}`)];
const only = process.argv[3]?.split(',');
const names = only ? all.filter((n) => only.includes(n)) : all;
const wheres = process.argv[4]?.split(',') ?? ['page', 'worker'];
const rows = [];
for (const where of wheres) {
  for (const name of names) {
    for (const level19 of name.includes('zstd') ? [false, true] : [false]) {
      // twice: the first run warms up the decoder's code; the second is reported
      await page.evaluate(([n, w, l]) => window.bench(n, w, l), [name, where, level19]);
      rows.push(await page.evaluate(([n, w, l]) => window.bench(n, w, l), [name, where, level19]));
    }
  }
}
const store = process.argv[3] ? undefined : await page.evaluate(() => window.opfs()).catch((e) => ({ error: e.message }));
console.log(JSON.stringify({ browser: `${kind} ${browser.version()}`, formats, rows, store }, null, 1));
await browser.close();
server.close();
