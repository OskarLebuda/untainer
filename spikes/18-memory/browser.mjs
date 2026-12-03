// Run scenario.mjs in Chrome (installed, headless) and measure the renderer from outside.
//   node spikes/18-memory/browser.mjs untainer <both|node> [cache=BYTES] [mem=MiB]
//   node spikes/18-memory/browser.mjs bare <both|node> [mem=MiB]
//   node spikes/18-memory/browser.mjs touch - [mem=MiB]
// add nojit to run unkernel with its JIT off
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { serve } from '../17-browser/server.mjs';
import { regions } from './vmmap.mjs';

const [mode, which] = process.argv.slice(2);
const arg = (k) => Number(process.argv.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1)) || undefined;
const out = process.env.VMMAP_DIR;
if (out) mkdirSync(out, { recursive: true });
const server = await serve();
const tag = `--untainer-spike=${process.pid}`;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [tag] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.exposeFunction('hostMemory', (phase) => {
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
  // the renderer that runs the page: the largest one
  const renderer = mine.filter((r) => r.cmd.includes('--type=renderer')).sort((a, b) => b.rss - a.rss)[0];
  const text = execSync(`vmmap -w ${renderer.pid}`, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (out) writeFileSync(`${out}/${mode}-${which}${process.argv.includes('nojit') ? '-nojit' : ''}${arg('cache') !== undefined ? `-cache${arg('cache')}` : ''}-${phase.replace(/\W+/g, '_')}.txt`, text);
  return {
    rendererRssMiB: Math.round(renderer.rss / 1024),
    allChromeRssMiB: Math.round(mine.reduce((n, r) => n + r.rss, 0) / 1024),
    vmmap: regions(text),
  };
});
const jit = process.argv.includes('nojit') ? '?jit=0' : '';
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/18-memory/page.html${jit}`);
await page.waitForFunction(() => window.ready);
const opts = { which, memoryMiB: arg('mem'), cacheBytes: arg('cache') };
if (mode === 'bare') {
  opts.disks = which === 'both'
    ? ['/spikes/out/postgres-17-alpine.ext4', '/spikes/out/node-24-alpine.ext4']
    : ['/spikes/out/node-24-alpine.ext4'];
}
const result = await page.evaluate(
  ([m, o]) => (m === 'bare' ? window.bareRun(o) : m === 'touch' ? window.touchRun(o) : window.untainerRun(o)),
  [mode, opts],
);
result.jitEnabled = !jit;
console.log(JSON.stringify({ host: 'chrome 158', ...result }, null, 2));
await browser.close();
server.close();
