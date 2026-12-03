// Spike: why lz4 erofs reads fail (full dmesg), and which compression the distro image uses.
import { createKernel, fetchDistro, openDisk } from 'unkernel'
const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
const distro = await fetchDistro('alpine')
console.log('distro', distro)
const disks = [await openDisk(out('rootfs-lz4.erofs'), { readOnly: true }), await openDisk(out('rootfs-lz4hc.erofs'), { readOnly: true }), await openDisk(distro, { readOnly: true })]
const vm = await createKernel({ distro, disks, memoryMiB: 1024, log: () => {} })
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root' }); console.log(`$ ${cmd} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`) }
await sh('dmesg -c >/dev/null; mkdir -p /mnt/b /mnt/c && mount -t erofs -o ro /dev/wdb /mnt/b && mount -t erofs -o ro /dev/wdc /mnt/c; cat /mnt/b/bin/busybox | wc -c; cat /mnt/c/bin/busybox | wc -c; dmesg')
// unkernel's own distro image (wda): superblock available_compr_algs (offset 1024+84); bit 3 = zstd
await sh('echo feature_incompat=$(od -A n -t x4 -j 1104 -N 4 /dev/wda) available_compr_algs=$(od -A n -t x2 -j 1108 -N 2 /dev/wda); cat /run/kw-lower/kw/distro/bin/busybox | wc -c; cmp /run/kw-lower/kw/distro/bin/busybox /bin/busybox && echo zstd-erofs-read-ok')
await sh('dd if=/dev/wda bs=4096 count=1 2>/dev/null | strings | head -5')
await vm.stop()
