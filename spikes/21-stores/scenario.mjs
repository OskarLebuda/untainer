// The runtime's own chunk pipeline in a tab (loadImage over HTTP, the OPFS store, the decoder
// worker, the shared cache with its buffer pool): Postgres, then Node, then optionally every
// file of both images read in the guest. Phases as in spikes/18-memory.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function guest(vm) {
  const r = await vm.exec('/bin/cat', ['/proc/meminfo'], { user: 'root' });
  const m = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(/:\s+/)).map(([k, v]) => [k, Math.round(Number.parseInt(v) / 1024)]));
  return { usedMiB: m.MemTotal - m.MemFree, cachedMiB: m.Cached, freeMiB: m.MemFree };
}

async function snapshot(rt, io, phase, cache) {
  const s = { ...cache.stats };
  return {
    phase,
    guest: await guest(rt.vm),
    jitMiB: +(rt.vm.stats().jit.bytes / 2 ** 20).toFixed(1),
    cache: { ...s, decodeMs: Math.round(s.decodeMs), sourceMB: +(s.sourceBytes / 1e6).toFixed(1), storeMB: +(s.storeBytes / 1e6).toFixed(1) },
    host: io.hostMemory ? await io.hostMemory(phase) : undefined,
  };
}

export async function run(untainer, io, { which = 'both', cacheMiB = 16, suffix = '', memoryMiB = 1024, readAll = false, starts = 1, noStore = false, fill = false }) {
  const cache = untainer.createChunkCache({ maxBytes: cacheMiB * 2 ** 20 });
  // noStore: nothing kept, every chunk fetched each time it is needed
  const store = noStore ? { get: async () => undefined, put: async () => {}, has: async () => false } : undefined;
  const t = performance.now();
  const rt = await untainer.createRuntime({ worker: true, memoryMiB });
  const out = { which, cacheMiB, suffix, memoryMiB, noStore, bootMs: Math.round(performance.now() - t), starts: [], phases: [] };
  out.phases.push(await snapshot(rt, io, 'boot', cache));
  for (let n = 0; n < starts; n++) {
    const s = {};
    const containers = [];
    if (which === 'both' || which === 'postgres') {
      const t0 = performance.now();
      const pg = await untainer.loadImage(`/dist/postgres-17-alpine${suffix}/`, { cache, ...(store ? { store } : {}) });
      const db = await rt.run(pg, { name: `db${n}`, env: { POSTGRES_PASSWORD: 'dev' } });
      await db.ready({ timeout: 300_000 });
      s.postgresReadyMs = Math.round(performance.now() - t0);
      containers.push(db);
    }
    if (which !== 'postgres') {
    const t1 = performance.now();
    const nd = await untainer.loadImage(`/dist/node-24-alpine${suffix}/`, { cache, ...(store ? { store } : {}) });
    const app = await rt.run(nd, { name: `app${n}`, cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"], probe: 'http:3000/' });
    await app.ready({ timeout: 300_000 });
    s.nodeReadyMs = Math.round(performance.now() - t1);
    containers.push(app);
    }
    out.starts.push(s);
    out.phases.push(await snapshot(rt, io, n === 0 ? 'running' : `running ${n + 1}`, cache));
    if (readAll) {
      // every file of both images, through the layers' own mounts
      const t2 = performance.now();
      await rt.vm.exec('/bin/sh', ['-c', 'for d in /run/unc/layers/*; do find $d -xdev -type f -exec cat {} + > /dev/null 2>&1; done'], { user: 'root' });
      out.readAllMs = Math.round(performance.now() - t2);
      out.phases.push(await snapshot(rt, io, `read all ${n + 1}`, cache));
      await sleep(5000);
      out.phases.push(await snapshot(rt, io, `read all ${n + 1} + 5 s`, cache));
      if (fill && n === starts - 1) {
        // fill the guest's free memory but 48 MiB: the footprint grows only by the guest pages the
        // host had not committed yet (as in spikes/18-memory)
        const free = out.phases.at(-1).guest.freeMiB;
        const mib = Math.max(0, free - 48);
        await rt.vm.exec('/bin/sh', ['-c', `mkdir -p /run/fill; mount -t tmpfs -o size=${mib + 16}m tmpfs /run/fill; dd if=/dev/zero of=/run/fill/x bs=1M count=${mib} 2>/dev/null`], { user: 'root' });
        out.fill = { mib, usedBefore: out.phases.at(-1).guest.usedMiB };
        out.phases.push(await snapshot(rt, io, 'filled', cache));
      }
    }
    for (const c of containers) await c.stop({ timeout: 2000 });
  }
  await rt.shutdown({ timeout: 1000 });
  return out;
}
