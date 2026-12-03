// Where the memory of Postgres plus Node in a VM goes, phase by phase. Shared by the Node runner
// and the page; no Node APIs here. Two ways to run the same apps:
// - untainer: the runtime, images from dist/ as chunks (as spikes/17-browser does);
// - bare: unkernel alone, each image an ext4 disk (made by make-ext4.mjs), mounted read-only
//   under an overlay with a tmpfs upper, started with unshare and a chroot-like pivot.
// At each phase: guest /proc/meminfo, the JIT counters (vm.stats().jit), and the host's view
// (io.hostMemory(phase): ps and vmmap of the process holding the VM).

const POSTGRES_ENV = 'POSTGRES_PASSWORD=dev PGDATA=/var/lib/postgresql/data PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=en_US.utf8';
const NODE_CMD = `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"`;

async function guest(vm) {
  const r = await vm.exec('/bin/cat', ['/proc/meminfo'], { user: 'root' });
  const m = Object.fromEntries(
    r.stdout.trim().split('\n').map((l) => l.split(/:\s+/)).map(([k, v]) => [k, Math.round(Number.parseInt(v) / 1024)]),
  );
  return { usedMiB: m.MemTotal - m.MemFree, cachedMiB: m.Cached, freeMiB: m.MemFree, slabMiB: m.Slab, pageTablesMiB: m.PageTables, anonMiB: m.AnonPages, shmemMiB: m.Shmem };
}

function jit(vm) {
  const j = vm.stats().jit;
  return { compiled: j.compiled, live: j.live, freed: j.freed, collected: j.collected, retained: j.retained, bytesMiB: +(j.bytes / 2 ** 20).toFixed(1) };
}

async function snapshot(vm, io, phase, extra) {
  return { phase, guest: await guest(vm), jit: jit(vm), host: io.hostMemory ? await io.hostMemory(phase) : undefined, ...extra?.() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitPort(vm, port) {
  for (let i = 0; i < 3000; i++) {
    try {
      (await vm.connect(port)).close();
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`port ${port} never opened`);
}

/**
 * Fill nearly all of the guest's free memory (tmpfs), after a snapshot: the host's footprint then
 * grows only by the guest pages it had not committed yet, so the pages it had committed are the
 * fill minus that growth.
 */
async function fill(vm, io, out) {
  const before = out.phases.at(-1);
  const free = before.guest.freeMiB;
  const mib = Math.max(0, free - 48);
  await vm.exec('/bin/sh', ['-c', `mkdir -p /run/fill; mount -t tmpfs -o size=${mib + 16}m tmpfs /run/fill; dd if=/dev/zero of=/run/fill/x bs=1M count=${mib} 2>/dev/null`], { user: 'root' });
  const after = await snapshot(vm, io, 'filled');
  out.phases.push(after);
  out.fill = { mib, guestUsedBefore: before.guest.usedMiB };
}

/** untainer: the runtime with images from chunks. */
export async function untainerRun(untainer, io, { which, worker = true, memoryMiB = 1024, cacheBytes }) {
  const load = async (base) => {
    const text = async (p) => new TextDecoder().decode(await io.fetchBytes(`${base}/${p}`));
    const manifest = untainer.parseManifest(JSON.parse(await text('manifest.json')));
    const stats = { raw: 0 };
    const layers = await Promise.all(
      manifest.layers.map(async (layer) => {
        const index = JSON.parse(await text(`layers/${layer.digest.slice(7)}.json`));
        return untainer.chunkedLayer({
          layer,
          index,
          cacheBytes,
          source: { fetchChunk: (_l, h) => io.fetchBytes(`${base}/chunks/${h.slice(0, 2)}/${h}.zst`) },
          decompress: async (b) => {
            const d = await io.decompress(b);
            stats.raw += d.length;
            return d;
          },
        });
      }),
    );
    return { image: { manifest, layers }, stats };
  };
  const t = performance.now();
  const rt = await untainer.createRuntime({ worker, memoryMiB });
  const out = { mode: 'untainer', which, worker, memoryMiB, cacheBytes: cacheBytes ?? 'default', bootMs: Math.round(performance.now() - t), phases: [] };
  out.phases.push(await snapshot(rt.vm, io, 'boot'));
  const pg = which === 'both' ? await load('dist/postgres-17-alpine') : undefined;
  const nd = await load('dist/node-24-alpine');
  const containers = [];
  if (pg) {
    const t0 = performance.now();
    const db = await rt.run(pg.image, { env: { POSTGRES_PASSWORD: 'dev' } });
    await db.ready({ timeout: 300_000 });
    out.postgresReadyMs = Math.round(performance.now() - t0);
    containers.push(db);
    await rt.vm.exec('/bin/sh', ['-c', `P=$(pgrep -o postgres); nsenter -t $P -m -p -- /usr/local/bin/gosu postgres /usr/local/bin/psql -qtAc "create table t as select g, md5(g::text) from generate_series(1,20000) g; select count(*) from t"`], { user: 'root' });
  }
  const t1 = performance.now();
  const app = await rt.run(nd.image, { cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"], probe: 'http:3000/' });
  await app.ready({ timeout: 300_000 });
  out.nodeReadyMs = Math.round(performance.now() - t1);
  containers.push(app);
  for (let i = 0; i < 20; i++) await (await rt.vm.fetch('http://localhost:3000/')).text();
  const raw = () => ({ chunksDecompressedMiB: +(((pg?.stats.raw ?? 0) + nd.stats.raw) / 2 ** 20).toFixed(1) });
  out.phases.push(await snapshot(rt.vm, io, 'running', raw));
  for (const c of containers) await c.stop({ timeout: 2000 });
  await rt.vm.exec('/bin/sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' });
  out.phases.push(await snapshot(rt.vm, io, 'stopped', raw));
  await sleep(10_000);
  out.phases.push(await snapshot(rt.vm, io, 'idle 10 s', raw));
  await fill(rt.vm, io, out);
  await rt.shutdown({ timeout: 1000 });
  return out;
}

/** bare: unkernel with ext4 disks, no untainer. */
export async function bareRun(unkernel, io, { which, worker = true, memoryMiB = 1024, disks }) {
  const t = performance.now();
  const vm = await unkernel.createKernel({ worker, memoryMiB, log: () => {}, disks });
  const out = { mode: 'bare', which, worker, memoryMiB, bootMs: Math.round(performance.now() - t), phases: [] };
  const sh = async (s) => {
    const r = await vm.exec('/bin/sh', ['-c', s], { user: 'root' });
    if (r.exitCode !== 0) throw new Error(`${s.slice(0, 80)}: ${r.stderr}`);
    return r.stdout.trim();
  };
  out.disks = await sh('ls /dev | grep -E "^(wd|vd)[a-z]$" | tr "\\n" " "');
  out.phases.push(await snapshot(vm, io, 'boot'));
  const names = which === 'both' ? ['postgres', 'node'] : ['node'];
  const devs = out.disks.trim().split(' ');
  const ENTER = `R=$1; shift
mount --make-rprivate /
mount -t proc proc $R/proc; mount -t sysfs -o ro sysfs $R/sys; mount -t tmpfs -o mode=755 tmpfs $R/dev
for n in null zero full random urandom tty; do touch $R/dev/$n; mount --bind /dev/$n $R/dev/$n; done
mkdir -p $R/dev/pts $R/dev/shm; mount -t devpts -o newinstance,ptmxmode=666 devpts $R/dev/pts; mount -t tmpfs tmpfs $R/dev/shm
ln -s /proc/self/fd $R/dev/fd; echo "127.0.0.1 localhost" > $R/etc/hosts
cd $R; mkdir -p .old; pivot_root . .old; cd /; umount -l /.old; rmdir /.old
exec /usr/bin/env -i "$@"
`;
  await sh(`cat > /run/enter <<'SH'\n${ENTER}SH`);
  for (const [i, name] of names.entries()) {
    await sh(`set -e; d=/run/b/${name}; mkdir -p $d/lower $d/rw $d/root
mount -t ext4 -o ro /dev/${devs[i]} $d/lower
mount -t tmpfs tmpfs $d/rw; mkdir -p $d/rw/u $d/rw/w
mount -t overlay overlay -o lowerdir=$d/lower,upperdir=$d/rw/u,workdir=$d/rw/w $d/root`);
  }
  const start = async (name, cmd, port) => {
    const t0 = performance.now();
    const p = await vm.spawn('/bin/sh', ['-c', `exec unshare -m -p -u -i -f /bin/sh /run/enter /run/b/${name}/root ${cmd}`], { pty: false, user: 'root' });
    p.stdout.cancel();
    p.stderr.cancel();
    await waitPort(vm, port);
    return Math.round(performance.now() - t0);
  };
  if (which === 'both') {
    out.postgresReadyMs = await start('postgres', `${POSTGRES_ENV} HOME=/root /usr/local/bin/docker-entrypoint.sh postgres`, 5432);
    await sh(`P=$(pgrep -o postgres); nsenter -t $P -m -p -- /usr/local/bin/gosu postgres /usr/local/bin/psql -qtAc "create table t as select g, md5(g::text) from generate_series(1,20000) g; select count(*) from t"`);
  }
  out.nodeReadyMs = await start('node', `PATH=/usr/local/bin:/usr/bin:/bin HOME=/root ${NODE_CMD}`, 3000);
  for (let i = 0; i < 20; i++) await (await vm.fetch('http://localhost:3000/')).text();
  out.phases.push(await snapshot(vm, io, 'running'));
  await sh('pkill postgres || true; pkill node || true; sleep 2; sync; echo 3 > /proc/sys/vm/drop_caches');
  out.phases.push(await snapshot(vm, io, 'stopped'));
  await sleep(10_000);
  out.phases.push(await snapshot(vm, io, 'idle 10 s'));
  await fill(vm, io, out);
  await vm.stop();
  return out;
}

/** The guest's memory as the host commits it: touch memory in the guest, free it, touch it again. */
export async function touchRun(unkernel, io, { worker = true, memoryMiB = 1024, mib = 300 }) {
  const vm = await unkernel.createKernel({ worker, memoryMiB, log: () => {} });
  const sh = (s) => vm.exec('/bin/sh', ['-c', s], { user: 'root' });
  const out = { mode: 'touch', worker, memoryMiB, mib, phases: [] };
  out.phases.push(await snapshot(vm, io, 'boot'));
  await sh(`dd if=/dev/zero of=/dev/shm/a bs=1M count=${mib} 2>/dev/null`);
  out.phases.push(await snapshot(vm, io, `wrote ${mib} MiB`));
  await sh('rm /dev/shm/a; sync; echo 3 > /proc/sys/vm/drop_caches');
  out.phases.push(await snapshot(vm, io, 'freed'));
  await sh(`dd if=/dev/zero of=/dev/shm/b bs=1M count=${mib} 2>/dev/null`);
  out.phases.push(await snapshot(vm, io, `wrote ${mib} MiB again`));
  await sh(`rm /dev/shm/b; dd if=/dev/zero of=/dev/shm/c bs=1M count=${2 * mib} 2>/dev/null`);
  out.phases.push(await snapshot(vm, io, `wrote ${2 * mib} MiB`));
  await vm.stop();
  return out;
}
