// Spike: how many disks, their names, erofs variants mount, a custom BlockDevice with read tracking.
import { createKernel, fetchDistro, openDisk, BaseDisk } from 'unkernel'
import { readFileSync } from 'node:fs'

const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
const N = Number(process.env.N ?? 30)

// custom DiskBase: an in-memory image that records which 256 KiB chunks were read
class TracedBase {
  constructor(bytes, name) { this.bytes = bytes; this.size = bytes.length; this.identity = `traced:${name}`; this.chunks = new Set(); this.reads = 0 }
  read(off, len) {
    this.reads++
    for (let c = Math.floor(off / 262144); c <= Math.floor((off + len - 1) / 262144); c++) this.chunks.add(c)
    return Promise.resolve(this.bytes.subarray(off, off + len))   // async on purpose
  }
}
const pad = (b) => { const n = Math.ceil(b.length / 4096) * 4096; const o = new Uint8Array(n); o.set(b); return o }
const traced = new TracedBase(pad(readFileSync(out('rootfs-lz4.erofs'))), 'lz4')

const variants = ['none', 'lz4', 'lz4hc', 'deflate']
const disks = [new BaseDisk(traced)]
for (const v of variants) disks.push(await openDisk(out(`rootfs-${v}.erofs`), { readOnly: true }))
while (disks.length < N) disks.push(await openDisk(out('app.erofs'), { readOnly: true }))

let vm
try {
  vm = await createKernel({ distro: await fetchDistro('alpine'), disks, memoryMiB: 1024, log: () => {} })
} catch (e) { console.log('createKernel failed with', N, 'disks:', e.message); process.exit(1) }
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root' }); console.log(`\n$ ${cmd}  [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`); return r }
await sh('ls /sys/block | tr "\\n" " "; echo; ls /sys/block | wc -l; blkid 2>/dev/null | head -3')
await sh('for d in b c d e f; do mkdir -p /mnt/$d; mount -t erofs -o ro /dev/wd$d /mnt/$d && echo "wd$d ok $(cat /mnt/$d/etc/untainer-test)"; done; dmesg | grep -i erofs | tail -5')
await sh('/mnt/b/bin/busybox echo traced-disk-exec-ok; ls /mnt/b/usr/lib | head -3')
console.log('traced disk reads:', traced.reads, 'distinct 256K chunks:', traced.chunks.size, 'of', Math.ceil(traced.size / 262144))
const last = String.fromCharCode(97 + N - 1)
await sh(`mkdir -p /mnt/last && mount -t erofs -o ro /dev/wd${last} /mnt/last 2>&1; ls /mnt/last; ls /dev/wd* | tail -3`)
await vm.stop()
