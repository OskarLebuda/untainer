// Spike: guest memory with Postgres + Node running together, layers as block devices vs files on 9p + loop.
// Variants: block | loop | loop-dio (losetup --direct-io=on) | loop-nocache (try remount 9p with cache=none, then dio).
// Needs out/node-24-alpine.erofs and out/postgres-17-alpine.erofs from 08-lazy.mjs.
import { createKernel, fetchDistro, directBackend, BaseDisk } from 'unkernel'
import { readFileSync, existsSync } from 'node:fs'

const variant = process.argv[2] ?? 'block'
const out = new URL('./out/', import.meta.url).pathname
const CH = 262144
const images = ['postgres-17-alpine', 'node-24-alpine']
for (const i of images) if (!existsSync(`${out}${i}.erofs`)) throw new Error(`missing out/${i}.erofs: run 08-lazy.mjs first`)

const layers = images.map((name) => {
  const bytes = readFileSync(`${out}${name}.erofs`)
  const touched = new Set()
  const note = (off, len) => { for (let c = Math.floor(off / CH); c <= Math.floor((off + len - 1) / CH); c++) touched.add(c) }
  return {
    name, bytes, touched,
    base: { size: bytes.length, identity: `spike:${name}`, read: (off, len) => { note(off, len); return Promise.resolve(bytes.subarray(off, off + len)) } },
    fs: {
      getattr: (p) => p === '/' ? { type: 'dir', mode: 0o755, uid: 0, gid: 0 } : { type: 'file', mode: 0o444, size: bytes.length, uid: 0, gid: 0, mtimeMs: 0 },
      readdir: () => [{ name: 'layer.erofs', type: 'file' }],
      open: () => ({ async read(off, len) { const n = Math.min(len, bytes.length - off); note(off, n); return bytes.subarray(off, off + n) } }),
    },
  }
})
const config = (name) => JSON.parse(readFileSync(`${out}oci/${name}/config.json`, 'utf8')).config
const block = variant === 'block'
const vm = await createKernel({
  distro: await fetchDistro('alpine'), memoryMiB: 2048, log: () => {}, net: directBackend(),
  ...(block ? { disks: layers.map((l) => new BaseDisk(l.base)) } : { mounts: Object.fromEntries(layers.map((l) => [`/run/unc/img/${l.name}`, { fs: l.fs, readOnly: true }])) }),
})
const sh = async (cmd, quiet = false) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 600000 }); if (!quiet || r.exitCode) console.log(`$ ${cmd.split('\n')[0].slice(0, 120)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`); return r }
const meminfo = async () => Object.fromEntries((await sh('cat /proc/meminfo', true)).stdout.trim().split('\n').map((l) => { const [k, v] = l.split(/:\s+/); return [k, Math.round(Number.parseInt(v) / 1024)] }))
const pick = (m) => ({ usedMiB: m.MemTotal - m.MemFree, cachedMiB: m.Cached, buffersMiB: m.Buffers, shmemMiB: m.Shmem, availableMiB: m.MemAvailable })

// losetup from util-linux for --direct-io (BusyBox's has no such flag); installed in every variant so they compare fairly
await sh('apk add -q losetup 2>&1 | tail -1; losetup --version', true)
if (variant === 'loop-nocache') await sh('for d in /run/unc/img/*; do mount -o remount,cache=none $d && echo remounted $d; done; mount | grep 9p')
const before = await meminfo()
for (const [i, l] of layers.entries()) {
  const dev = block ? `/dev/wd${String.fromCharCode(98 + i)}` : `$(losetup -f --show -r ${variant === 'loop' ? '' : '--direct-io=on '}/run/unc/img/${l.name}/layer.erofs)`
  await sh(`set -e; D=${dev}; mkdir -p /l/${l.name} /c/${l.name}/rw /c/${l.name}/root; mount -t erofs -o ro $D /l/${l.name}
mount -t tmpfs tmpfs /c/${l.name}/rw; mkdir -p /c/${l.name}/rw/u /c/${l.name}/rw/w
mount -t overlay overlay -o lowerdir=/l/${l.name},upperdir=/c/${l.name}/rw/u,workdir=/c/${l.name}/rw/w /c/${l.name}/root`, true)
}
if (!block) await sh('losetup -l -O NAME,DIO,BACK-FILE')
const ENTER = `#!/bin/sh
set -e
R=$1; shift
mount --make-rprivate /
mount -t proc proc $R/proc; mount -t sysfs -o ro sysfs $R/sys; mount -t tmpfs -o mode=755 tmpfs $R/dev
for n in null zero full random urandom tty; do touch $R/dev/$n; mount --bind /dev/$n $R/dev/$n; done
mkdir -p $R/dev/pts $R/dev/shm; mount -t devpts -o newinstance,ptmxmode=666 devpts $R/dev/pts; mount -t tmpfs tmpfs $R/dev/shm; mount -t tmpfs tmpfs $R/tmp
ln -s /proc/self/fd $R/dev/fd; echo "127.0.0.1 localhost" > $R/etc/hosts
mkdir -p $R/.old; cd $R; pivot_root . .old; cd /; umount -l /.old; rmdir /.old
exec env -i "$@"
`
await sh(`cat > /c/enter <<'SH'\n${ENTER}SH\nchmod +x /c/enter`, true)
const start = async (name, cmd, port) => {
  const env = (config(name).Env ?? []).map((e) => `'${e}'`).join(' ')
  const t0 = performance.now()
  const p = await vm.spawn('sh', ['-c', `unshare -m -p -u -i -f /c/enter /c/${name}/root ${env} POSTGRES_PASSWORD=dev HOME=/root ${cmd}`], { pty: false, user: 'root' })
  p.stdout.cancel(); p.stderr.cancel()
  for (let i = 0; i < 1200; i++) { try { (await vm.connect(port)).close(); return Math.round(performance.now() - t0) } catch { await new Promise((r) => setTimeout(r, 100)) } }
  return -1
}
const pgReadyMs = await start('postgres-17-alpine', 'docker-entrypoint.sh postgres', 5432)
const nodeReadyMs = await start('node-24-alpine', `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"`, 3000)
// light work so that both apps touch more than their start path
await sh(`P=$(pgrep -o postgres); nsenter -t $P -m -p -- /usr/local/bin/gosu postgres /usr/local/bin/psql -qtAc "create table t as select g, md5(g::text) from generate_series(1,20000) g; select count(*) from t"`, true)
for (let i = 0; i < 20; i++) await (await vm.fetch('http://localhost:3000/')).text()
const after = await meminfo()
await sh('sync; echo 1 > /proc/sys/vm/drop_caches', true)
const dropped = await meminfo()
const chunks = Object.fromEntries(layers.map((l) => [l.name, l.touched.size]))
console.log(JSON.stringify({ variant, pgReadyMs, nodeReadyMs, chunksTouched: chunks, totalChunks: Object.values(chunks).reduce((a, b) => a + b, 0),
  before: pick(before), afterBothReady: pick(after), afterDropCaches: pick(dropped), hostRssMiB: Math.round(process.memoryUsage().rss / 2 ** 20) }))
await vm.stop()
