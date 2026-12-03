// Spike: layers as files on a 9p mount (custom Fs) + loop device: attach images after boot,
// and work in worker mode where custom BlockDevices are not allowed.
import { createKernel, fetchDistro, encodeSnapshot } from 'unkernel'
import { readFileSync } from 'node:fs'

const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
const worker = process.env.WORKER === '1'

// a read-only Fs exposing one file per layer, recording reads in 256 KiB chunks
function layerFs(files) {
  const reads = new Map()
  return {
    reads,
    getattr(p) {
      if (p === '/') return { type: 'dir', mode: 0o755, uid: 0, gid: 0 }
      const b = files[p.slice(1)]
      if (!b) { const e = new Error('nope'); e.code = 'ENOENT'; throw e }
      return { type: 'file', mode: 0o444, size: b.length, uid: 0, gid: 0, mtimeMs: 0 }
    },
    readdir: () => Object.keys(files).map((name) => ({ name, type: 'file' })),
    open(p) {
      const b = files[p.slice(1)]
      return {
        async read(off, len) {
          const s = reads.get(p) ?? new Set(); reads.set(p, s)
          for (let c = Math.floor(off / 262144); c <= Math.floor((off + len - 1) / 262144); c++) s.add(c)
          return b.subarray(off, Math.min(off + len, b.length))
        },
      }
    },
  }
}
const base = readFileSync(out('rootfs-none.erofs'))
const fs1 = layerFs({ 'base.erofs': base })
const t0 = performance.now()
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, worker, log: () => {}, ...(worker ? {} : { mounts: { '/run/unc/img/base': fs1 } }) })
console.log('mode', worker ? 'worker' : 'inline', 'boot ms', Math.round(performance.now() - t0))
const sh = async (cmd) => { const t = performance.now(); const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 120000 }); console.log(`$ ${cmd.slice(0, 140)} [exit ${r.exitCode}, ${Math.round(performance.now() - t)} ms]\n${(r.stdout + r.stderr).trim()}`); return r }
if (worker) {
  const m = await vm.mount('/run/unc/img/base', fs1, { readOnly: true })
  console.log('runtime mount in worker mode ok', !!m)
}
await sh('ls -l /run/unc/img/base; mkdir -p /run/unc/layers/base && mount -t erofs -o ro,loop /run/unc/img/base/base.erofs /run/unc/layers/base && cat /run/unc/layers/base/etc/untainer-test && losetup -a')
await sh('/run/unc/layers/base/bin/busybox echo exec-from-loop-ok; cmp /run/unc/layers/base/bin/busybox /bin/busybox && echo same')
await sh('time tar -cf - -C /run/unc/layers/base . | wc -c')
console.log('9p chunks read', [...fs1.reads].map(([k, v]) => `${k}: ${v.size}/${Math.ceil(base.length / 262144)}`))
// attach a second image after boot
const fs2 = layerFs({ 'app.erofs': readFileSync(out('app.erofs')) })
await vm.mount('/run/unc/img/app', fs2, { readOnly: true })
await sh('mkdir -p /run/unc/layers/app && mount -t erofs -o ro,loop /run/unc/img/app/app.erofs /run/unc/layers/app && cat /run/unc/layers/app/srv/index.html && echo hot-attach-ok')
// fanotify + cgroups
await sh('cat /sys/fs/cgroup/cgroup.controllers; cat /sys/fs/cgroup/cgroup.subtree_control; echo +pids > /sys/fs/cgroup/cgroup.subtree_control; cat /sys/fs/cgroup/cgroup.subtree_control; mkdir -p /sys/fs/cgroup/t && echo 5 > /sys/fs/cgroup/t/pids.max && ls /sys/fs/cgroup/t | tr "\\n" " "')
if (!worker) {
  const t = performance.now()
  const snap = await vm.snapshot()
  const enc = encodeSnapshot(snap)
  console.log('snapshot (running, 1024 MiB guest) encoded bytes', enc.byteLength ?? enc.length, 'ms', Math.round(performance.now() - t))
}
await vm.stop()
