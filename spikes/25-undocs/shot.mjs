import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { serveDirectory } from '../../packages/untainer/src/cli/serve.ts';
const [dir, out] = process.argv.slice(2);
const server = await serveDirectory(dir, { port: 0, host: '127.0.0.1' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
for (const [w, h] of [[390, 844], [1440, 900]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}-${w}.png`, fullPage: true });
  const info = await page.evaluate(() => ({ header: !!document.querySelector('header'), footer: !!document.querySelector('footer'), dark: document.documentElement.classList.contains('dark'), bodyBg: getComputedStyle(document.body).backgroundColor }));
  console.log(w, JSON.stringify(info));
}
await browser.close();
server.close();
