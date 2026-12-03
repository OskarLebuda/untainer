// node spikes/21-stores/browser.mjs [cache=MiB] [suffix=-64k] [readall] [starts=N] [which=node|both] [mem=MiB] [nostore]
import { execSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';

const arg = (k) => process.argv.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
const server = await serve();
const tag = `--untainer-spike=${process.pid}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [tag] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text().slice(0, 300)));
let requests = 0;
let bytes = 0;
page.on('requestfinished', async (r) => {
  if (!r.url().includes('/dist/')) return;
  requests++;
  bytes += (await r.sizes().catch(() => ({ responseBodySize: 0 }))).responseBodySize;
});
await page.exposeFunction('hostMemory', () => {
  const rows = execSync('ps -axo pid=,ppid=,rss=,command=', { encoding: 'utf8' }).trim().split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd }));
  const tree = new Set(rows.filter((r) => r.cmd.includes(tag)).map((r) => r.pid));
  for (let grew = true; grew; ) { grew = false; for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) (tree.add(r.pid), (grew = true)); }
  const renderer = rows.filter((r) => tree.has(r.pid) && r.cmd.includes('--type=renderer')).sort((a, b) => b.rss - a.rss)[0];
  const text = execSync(`vmmap -summary ${renderer.pid} 2>/dev/null`, { encoding: 'utf8', maxBuffer: 1 << 26 });
  const fp = /Physical footprint:\s+([\d.]+)([KMG])/.exec(text);
  return { footprintMiB: Math.round(Number(fp[1]) * { K: 1 / 1024, M: 1, G: 1024 }[fp[2]]), rssMiB: Math.round(renderer.rss / 1024), httpRequests: requests, httpMB: +(bytes / 1e6).toFixed(1) };
});
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/21-stores/page.html`);
await page.waitForFunction(() => window.ready);
const opts = { cacheMiB: Number(arg('cache') ?? 16), suffix: arg('suffix') ?? '', readAll: process.argv.includes('readall'), starts: Number(arg('starts') ?? 1), which: arg('which') ?? 'both', memoryMiB: Number(arg('mem') ?? 1024), noStore: process.argv.includes('nostore') };
const result = await page.evaluate((o) => window.run(o), opts);
console.log(JSON.stringify(result));
await browser.close();
server.close();
