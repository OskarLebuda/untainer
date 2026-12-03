// node spikes/24-isolation/run.mjs <none|corp|credentialless|sw> [chrome|webkit|firefox] [cost]
// sw: no headers from the server; the page registers sw.js, which adds them, and reloads.
import { chromium, firefox, webkit } from '../node_modules/playwright-core/index.mjs';
import { serve } from './server.mjs';

const mode = process.argv[2] ?? 'none';
const kind = process.argv[3] ?? 'chrome';
const server = await serve(mode === 'sw' ? 'none' : mode);
const browser = kind === 'chrome' ? await chromium.launch({ channel: 'chrome', headless: true }) : await { firefox, webkit }[kind].launch({ headless: true });
const page = await browser.newPage();
const base = `http://127.0.0.1:${server.address().port}`;
if (mode === 'sw') {
  await page.goto(`${base}/spikes/24-isolation/sw-install.html`);
  await page.waitForFunction(() => window.installed, null, { timeout: 30_000 });
}
await page.goto(`${base}/spikes/24-isolation/page.html`);
await page.waitForFunction(() => window.ready, null, { timeout: 30_000 });
const result = process.argv.includes('cost')
  ? await page.evaluate(() => window.cost()).catch((e) => ({ evaluateError: e.message.slice(0, 300) }))
  : await page.evaluate(() => window.check()).catch((e) => ({ evaluateError: e.message.slice(0, 300) }));
console.log(JSON.stringify({ mode, browser: `${kind} ${browser.version()}`, ...result }, null, 1));
await browser.close();
server.close();
