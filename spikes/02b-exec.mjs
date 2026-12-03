// Spike: execute a binary from each erofs variant (async and sync custom disks, file disks).
import { createKernel, fetchDistro, openDisk, BaseDisk } from 'unkernel'
import { readFileSync } from 'node:fs'
const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
const pad = (b) => { const n = Math.ceil(b.length / 4096) * 4096; const o = new Uint8Array(n); o.set(b); return o }
const mem = (f, sync) => ({ bytes: pad(readFileSync(out(f))), get size() { return this.bytes.length }, identity: 'm:' + f + sync,
  read(off, len) { const v = this.bytes.subarray(off, off + len); return sync ? v : Promise.resolve(v) } })
const disks = [
  new BaseDisk(mem('rootfs-lz4.erofs', false)),   // wdb async
  new BaseDisk(mem('rootfs-lz4.erofs', true)),    // wdc sync
  await openDisk(out('rootfs-lz4.erofs'), { readOnly: true }), // wdd
  await openDisk(out('rootfs-none.erofs'), { readOnly: true }), // wde
]
const vm = await createKernel({ distro: await fetchDistro('alpine'), disks, memoryMiB: 1024, log: () => {} })
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root' }); console.log(`$ ${cmd} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`) }
for (const d of 'bcde') await sh(`mkdir -p /mnt/${d} && mount -t erofs -o ro /dev/wd${d} /mnt/${d} && ls -l /mnt/${d}/bin/busybox && /mnt/${d}/bin/busybox echo exec-ok-${d}; cmp /mnt/${d}/bin/busybox /bin/busybox && echo same`)
await sh('file /bin/busybox 2>/dev/null; ls -l /bin/busybox; /bin/busybox echo host-busybox-ok')
await vm.stop()
