// The smallest guest memory (memoryMiB) with which an image starts and passes its probe, by
// bisection in steps of 16 MiB, and the peak of MemTotal - MemAvailable during that start.
//   node spikes/23-min-memory.mjs <node|postgres> [low] [high]
// Uses the packed runtime (packages/untainer/dist) and the images in dist/.
import * as untainer from '../packages/untainer/dist/node.mjs';

const which = process.argv[2] ?? 'node';
let low = Number(process.argv[3] ?? 32);
let high = Number(process.argv[4] ?? 1024);
const STEP = Number(process.env.STEP ?? 16);
const spec = {
  node: {
    dir: 'dist/node-24-alpine',
    run: { cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"], probe: 'http:3000/' },
    check: async (c) => (await (await c.fetch('/', { port: 3000 })).text()) === 'ok',
  },
  postgres: {
    dir: 'dist/postgres-17-alpine',
    run: { env: { POSTGRES_PASSWORD: 'dev' } },
    check: async (c) => (await c.exec('psql', ['-U', 'postgres', '-tAc', 'select 1'], { user: 'postgres' })).stdout.trim() === '1',
  },
}[which];

/** One attempt: boot with `mib`, start, wait for the probe, check, and record the peak. */
async function attempt(mib) {
  const started = performance.now();
  let rt;
  let peak = 0;
  let sampling = true;
  try {
    rt = await untainer.createRuntime({ memoryMiB: mib, images: [await untainer.loadImage(spec.dir)] });
    const sample = async () => {
      while (sampling) {
        const r = await rt.vm.exec('/bin/cat', ['/proc/meminfo'], { user: 'root' }).catch(() => undefined);
        if (r) {
          const m = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(/:\s+/)).map(([k, v]) => [k, Number.parseInt(v) / 1024]));
          peak = Math.max(peak, m.MemTotal - m.MemAvailable);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const sampler = sample();
    const c = await rt.run(spec.dir.split('/')[1].split('-')[0], spec.run);
    await c.ready({ timeout: 180_000 });
    const ok = await spec.check(c);
    // a little longer: what the app does right after it is ready counts too
    await new Promise((r) => setTimeout(r, 2000));
    sampling = false;
    await sampler;
    return { mib, ok, ms: Math.round(performance.now() - started), peakMiB: Math.round(peak) };
  } catch (error) {
    return { mib, ok: false, ms: Math.round(performance.now() - started), error: String(error.message ?? error).split('\n')[0].slice(0, 160), peakMiB: Math.round(peak) };
  } finally {
    sampling = false;
    await rt?.shutdown({ timeout: 1000 }).catch(() => {});
  }
}

const tries = [];
const top = await attempt(high);
tries.push(top);
if (!top.ok) throw new Error(`does not start even with ${high} MiB: ${JSON.stringify(top)}`);
while (high - low > STEP) {
  const mid = Math.round((low + high) / 2 / STEP) * STEP;
  const r = await attempt(mid);
  tries.push(r);
  console.error(JSON.stringify(r));
  if (r.ok) high = mid;
  else low = mid;
}
console.log(JSON.stringify({ which, minimumMiB: high, tries }));
