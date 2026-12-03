// The same scenario in Chrome started directly (headless), with no DevTools protocol attached:
// Playwright enables the Network domain on every page, and Chrome then keeps response bodies for
// DevTools. The page asks this server to measure it (POST /__measure) and posts its result.
//   node spikes/21-stores/direct.mjs [cache=MiB] [readall] [mem=MiB] [which=both|node] [dump]
import { execSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };
const arg = (k) => process.argv.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
const profile = mkdtempSync(join(tmpdir(), 'untainer-direct-'));
let done;
const finished = new Promise((r) => (done = r));

// Chrome's memory dump through the browser target only (Tracing), without attaching to the page
async function memoryDump(rendererPid) {
  const portFile = join(profile, 'DevToolsActivePort');
  if (!existsSync(portFile)) return undefined;
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((r, f) => ((ws.onopen = r), (ws.onerror = f)));
  let id = 0;
  const waiting = new Map();
  const events = [];
  let complete;
  const completed = new Promise((r) => (complete = r));
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) waiting.get(m.id)?.(m);
    else if (m.method === 'Tracing.dataCollected') events.push(...m.params.value);
    else if (m.method === 'Tracing.tracingComplete') complete();
  };
  const send = (method, params = {}) => new Promise((r) => { const n = ++id; waiting.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await send('Tracing.start', { traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } }, transferMode: 'ReportEvents' });
  await send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' });
  await send('Tracing.end');
  await completed;
  ws.close();
  const dump = events.find((e) => e.ph === 'v' && e.pid === rendererPid && e.args?.dumps?.allocators);
  if (!dump) return { error: 'no dump' };
  const mib = (a) => +(Number.parseInt(a?.attrs?.size?.value ?? '0', 16) / 2 ** 20).toFixed(1);
  const all = Object.entries(dump.args.dumps.allocators).map(([name, a]) => [name, mib(a)]);
  return { detail: Object.fromEntries(all.filter(([n, v]) => n.split('/').length <= 3 && v >= 1)) };
}

async function measure() {
  const rows = execSync('ps -axo pid=,ppid=,rss=,command=', { encoding: 'utf8' }).trim().split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd }));
  const tree = new Set(rows.filter((r) => r.cmd.includes(profile) && !r.cmd.includes('--type=')).map((r) => r.pid));
  for (let grew = true; grew; ) { grew = false; for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) (tree.add(r.pid), (grew = true)); }
  const renderer = rows.filter((r) => tree.has(r.pid) && r.cmd.includes('--type=renderer')).sort((a, b) => b.rss - a.rss)[0];
  const text = execSync(`vmmap -summary ${renderer.pid} 2>/dev/null`, { encoding: 'utf8', maxBuffer: 1 << 26 });
  const fp = /Physical footprint:\s+([\d.]+)([KMG])/.exec(text);
  return {
    footprintMiB: Math.round(Number(fp[1]) * { K: 1 / 1024, M: 1, G: 1024 }[fp[2]]),
    rssMiB: Math.round(renderer.rss / 1024),
    ...(process.argv.includes('dump') ? { dump: await memoryDump(renderer.pid) } : {}),
  };
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (url.pathname === '/__measure') {
        measure().then((m) => res.writeHead(200, { 'content-type': 'application/json', 'cross-origin-resource-policy': 'same-origin' }).end(JSON.stringify(m)));
      } else {
        res.writeHead(204).end();
        done(body);
      }
    });
    return;
  }
  const path = join(ROOT, normalize(decodeURIComponent(url.pathname)));
  try {
    if (!statSync(path).isFile()) throw new Error();
  } catch {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
  });
  createReadStream(path).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const params = new URLSearchParams({ auto: '1', cache: arg('cache') ?? '16', mem: arg('mem') ?? '1024', which: arg('which') ?? 'both', suffix: arg('suffix') ?? '', readall: process.argv.includes('readall') ? '1' : '', fill: process.argv.includes('fill') ? '1' : '' });
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--user-data-dir=${profile}`, ...(process.argv.includes('dump') ? ['--remote-debugging-port=0'] : []), '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  `http://127.0.0.1:${server.address().port}/spikes/21-stores/page.html?${params}`,
], { stdio: 'ignore' });
const timer = setTimeout(() => done(JSON.stringify({ error: 'no result in 20 minutes' })), 1_200_000);
const result = await finished;
clearTimeout(timer);
console.log(result);
chrome.kill();
server.close();
// Chrome may still be writing its profile as it exits
await new Promise((r) => setTimeout(r, 1000));
try {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
} catch {}
