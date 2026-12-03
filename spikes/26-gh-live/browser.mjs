// The hello image from GitHub by reference in a browser, cold (memory store, new cache): time to
// ready and the requests to the hosting (as Playwright sees them).
//   node spikes/26-gh-live/browser.mjs <reference> [chrome|chromium|webkit|firefox]
import { chromium, firefox, webkit } from '../node_modules/playwright-core/index.mjs';
import { serve } from '../17-browser/server.mjs';

const [ref, kind = 'chrome'] = process.argv.slice(2);
const server = await serve();
const browser = kind === 'chrome' ? await chromium.launch({ channel: 'chrome', headless: true }) : await { chromium, firefox, webkit }[kind].launch({ headless: true });
const page = await browser.newPage();
const hosted = [];
page.on('request', (r) => {
  const u = r.url();
  if (u.includes('raw.githubusercontent.com') || u.includes('cdn.jsdelivr.net') || u.includes('github.io')) hosted.push(u);
});
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/26-gh-live/page.html`);
await page.waitForFunction(() => window.ready);
const result = await page.evaluate((r) => window.measure(r), ref);
console.log(JSON.stringify({
  host: `${kind} ${browser.version()}`,
  ref,
  ...result,
  requests: hosted.length,
  byKind: { manifest: hosted.filter((u) => u.endsWith('manifest.json')).length, index: hosted.filter((u) => u.includes('/layers/')).length, chunks: hosted.filter((u) => u.includes('/chunks/')).length },
}));
await browser.close();
server.close();
