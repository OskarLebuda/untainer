// Run common.mjs in Chrome (the installed one, headless), cross-origin isolated.
//   node spikes/17-browser/browser.mjs <worker|inline> [nodio] [ra=KB] [mem=MiB]
import { execSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { serve } from './server.mjs';

const server = await serve();
const tag = `--untainer-spike=${process.pid}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [tag] });
const page = await browser.newPage();
// resident memory of the browser's processes, from ps: the renderer (the tab, its workers and the
// guest's memory) and everything else Chrome runs
await page.exposeFunction('psMemory', () => {
  const rows = execSync('ps -axo pid=,ppid=,rss=,command=', { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd }));
  const tree = new Set(rows.filter((r) => r.cmd.includes(tag)).map((r) => r.pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) (tree.add(r.pid), (grew = true));
  }
  const mine = rows.filter((r) => tree.has(r.pid));
  const mib = (list) => Math.round(list.reduce((n, r) => n + r.rss, 0) / 1024);
  // each renderer separately, with its physical footprint (what the system charges it for)
  const renderers = mine
    .filter((r) => r.cmd.includes('--type=renderer'))
    .map((r) => {
      const text = execSync(`vmmap -summary ${r.pid} 2>/dev/null`, { encoding: 'utf8', maxBuffer: 1 << 26 });
      const fp = /Physical footprint:\s+([\d.]+)([KMG])/.exec(text);
      return {
        pid: r.pid,
        rssMiB: Math.round(r.rss / 1024),
        footprintMiB: fp ? Math.round(Number(fp[1]) * { K: 1 / 1024, M: 1, G: 1024 }[fp[2]]) : null,
      };
    });
  return {
    rendererMiB: mib(mine.filter((r) => r.cmd.includes('--type=renderer'))),
    allProcessesMiB: mib(mine),
    renderers,
  };
});
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => m.type() === 'error' && console.log('[page]', m.text()));
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/17-browser/page.html`);
await page.waitForFunction(() => window.ready);
const worker = process.argv[2] !== 'inline';
const dio = !process.argv.includes('nodio');
const ra = Number(process.argv.find((a) => a.startsWith('ra='))?.slice(3)) || undefined;
const memoryMiB = Number(process.argv.find((a) => a.startsWith('mem='))?.slice(4)) || undefined;
const result = await page.evaluate(([w, d, r, m]) => window.spike(w, d, r, m), [worker, dio, ra, memoryMiB]);
console.log(JSON.stringify({ host: await page.evaluate(() => navigator.userAgent), ...result }, null, 2));
await browser.close();
server.close();
