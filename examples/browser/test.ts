// Open the built example in a browser and check that node answers.
//   pnpm image && pnpm build && pnpm test       BROWSER: chrome (default), chromium, firefox, webkit
import { spawn } from 'node:child_process';
import { chromium, firefox, webkit } from 'playwright-core';

const name = process.env.BROWSER ?? 'chrome';
const port = 4173;
const serve = spawn('node', ['../../dist/cli.mjs', 'serve', 'dist', '--port', String(port)], {
  stdio: 'inherit',
});
try {
  await new Promise((resolve) => setTimeout(resolve, 500));
  const browser =
    name === 'chrome'
      ? await chromium.launch({ channel: 'chrome', headless: true })
      : await { chromium, firefox, webkit }[name as 'chromium' | 'firefox' | 'webkit'].launch({
          headless: true,
        });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/?auto`);
    const handle = await page.waitForFunction(
      () => (window as unknown as { result?: string }).result,
      null,
      {
        timeout: 300_000,
      },
    );
    const result = (await handle.jsonValue()) as string;
    console.log(`${name}: ${result.trim()}`);
    console.log(await page.locator('#log').textContent());
    if (!result.startsWith('hello from node')) process.exitCode = 1;
    // the same answer in the frame, from the published URL
    if (!/frame: hello from node/.test((await page.locator('#log').textContent()) ?? '')) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
} finally {
  serve.kill();
}
