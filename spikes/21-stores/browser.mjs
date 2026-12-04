// node spikes/21-stores/browser.mjs [cache=MiB] [suffix=-64k] [readall] [starts=N] [which=node|both] [mem=MiB] [nostore] [dump] [fill] [nojit]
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
// a request counts at once, its size only once r.sizes() answers: how many have not yet
let pending = 0;
page.on('requestfinished', async (r) => {
  if (!r.url().includes('/dist/')) return;
  requests++;
  pending++;
  const sizes = await r.sizes().catch((error) => ({ responseBodySize: 0, error: String(error) }));
  // a response counted as nothing: which, and why, so that a short total can be explained
  if (!sizes.responseBodySize || sizes.error) {
    zero.push({ url: r.url().split('/').slice(-2).join('/'), ...sizes });
  }
  bytes += sizes.responseBodySize;
  pending--;
});
const zero = [];
// Chrome's own memory dump (memory-infra): the size of each allocator in the renderer
const cdp = process.argv.includes('dump') ? await browser.newBrowserCDPSession() : undefined;
async function memoryDump(rendererPid) {
  const events = [];
  const onData = (e) => events.push(...e.value);
  cdp.on('Tracing.dataCollected', onData);
  await cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } },
    transferMode: 'ReportEvents',
  });
  await cdp.send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' });
  const done = new Promise((r) => cdp.once('Tracing.tracingComplete', r));
  await cdp.send('Tracing.end');
  await done;
  cdp.off('Tracing.dataCollected', onData);
  const dump = events.find((e) => e.ph === 'v' && e.pid === rendererPid && e.args?.dumps?.allocators);
  if (!dump) return { error: `no dump for ${rendererPid}`, pids: [...new Set(events.filter((e) => e.ph === 'v').map((e) => e.pid))] };
  const mib = (a) => +(Number.parseInt(a?.attrs?.size?.value ?? '0', 16) / 2 ** 20).toFixed(1);
  const all = Object.entries(dump.args.dumps.allocators).map(([name, a]) => [name, mib(a)]);
  return { top: Object.fromEntries(all.filter(([n, v]) => !n.includes('/') && v >= 1)), detail: Object.fromEntries(all.filter(([n, v]) => n.split('/').length <= 3 && v >= 4)) };
}

await page.exposeFunction('hostMemory', async () => {
  const rows = execSync('ps -axo pid=,ppid=,rss=,command=', { encoding: 'utf8' }).trim().split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd }));
  const tree = new Set(rows.filter((r) => r.cmd.includes(tag)).map((r) => r.pid));
  for (let grew = true; grew; ) { grew = false; for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) (tree.add(r.pid), (grew = true)); }
  const renderer = rows.filter((r) => tree.has(r.pid) && r.cmd.includes('--type=renderer')).sort((a, b) => b.rss - a.rss)[0];
  const text = execSync(`vmmap -summary ${renderer.pid} 2>/dev/null`, { encoding: 'utf8', maxBuffer: 1 << 26 });
  const fp = /Physical footprint:\s+([\d.]+)([KMG])/.exec(text);
  return {
    footprintMiB: Math.round(Number(fp[1]) * { K: 1 / 1024, M: 1, G: 1024 }[fp[2]]),
    rssMiB: Math.round(renderer.rss / 1024),
    httpRequests: requests,
    httpMB: +(bytes / 1e6).toFixed(1),
    httpSizesPending: pending,
    // the server's own count of the same requests (under /dist/)
    serverRequests: server.sent.byPath.filter(([u]) => u.includes('/dist/')).length,
    serverMB: +(server.sent.byPath.filter(([u]) => u.includes('/dist/')).reduce((n, [, b]) => n + b, 0) / 1e6).toFixed(1),
    httpZero: zero.slice(),
    ...(cdp ? { dump: await memoryDump(renderer.pid) } : {}),
  };
});
await page.goto(`http://127.0.0.1:${server.address().port}/spikes/21-stores/page.html${process.argv.includes('nojit') ? '?jit=0' : ''}`);
await page.waitForFunction(() => window.ready);
const opts = { cacheMiB: Number(arg('cache') ?? 16), suffix: arg('suffix') ?? '', readAll: process.argv.includes('readall'), starts: Number(arg('starts') ?? 1), which: arg('which') ?? 'both', memoryMiB: Number(arg('mem') ?? 1024), noStore: process.argv.includes('nostore'), fill: process.argv.includes('fill') };
const result = await page.evaluate((o) => window.run(o), opts);
console.log(JSON.stringify({ ...result, jit: !process.argv.includes('nojit') }));
await browser.close();
server.close();
