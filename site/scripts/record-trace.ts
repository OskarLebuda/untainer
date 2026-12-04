// Record a real run of the landing page's demo, for the browsers that cannot run it: start the
// built site, open it in Chrome (headless) with ?autostart, and keep the run's events as
// site/public/demo/node-trace.json. Needs the demo image in place and the site built with it:
// `VITE_DEMO_IMAGE=/images/node-24-alpine/ pnpm build`
// (site/scripts/demo-image.ts).
//   node site/scripts/record-trace.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { serveDirectory } from '../../packages/untainer/src/cli/serve.ts';

const site = new URL('../', import.meta.url).pathname;
const server = await serveDirectory(`${site}.output/public`, { port: 0, host: '127.0.0.1' });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?autostart`);
  const handle = await page.waitForFunction(
    () => (window as unknown as { __untainerTrace?: unknown }).__untainerTrace,
    null,
    {
      timeout: 300_000,
    },
  );
  const events = (await handle.jsonValue()) as Array<{
    t: number;
    line?: { kind: string; text: string };
  }>;
  const failed = events.find((e) => e.line?.kind === 'error');
  if (failed) throw new Error(`the run failed: ${failed.line!.text}`);
  mkdirSync(`${site}public/demo`, { recursive: true });
  const recording = {
    recorded: new Date().toISOString(),
    browser: `chrome ${browser.version()}`,
    events,
  };
  writeFileSync(`${site}public/demo/node-trace.json`, `${JSON.stringify(recording)}\n`);
  console.log(
    `${events.length} events, ${events.at(-1)!.t} ms; ${events
      .filter((e) => e.line)
      .map((e) => e.line!.text)
      .join(' | ')}`,
  );
} finally {
  await browser.close();
  server.close();
}
