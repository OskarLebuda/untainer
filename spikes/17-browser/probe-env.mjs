import { chromium } from 'playwright-core';
import { serve } from './server.mjs';
const server = await serve();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage();
page.on('console', (m) => console.log('[page]', m.text()));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/17-browser/page.html`);
await page.waitForFunction(() => window.ready);
console.log(await page.evaluate(async () => {
  let zstd = false;
  try { new DecompressionStream('zstd'); zstd = true; } catch {}
  const support = await window.unkernel.checkSupport();
  return { ua: navigator.userAgent, crossOriginIsolated, zstd, cores: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory, support };
}));
await browser.close(); server.close();
