// Spike: what is unkernel's bundled data disk template, and how does the base shell (no distro)
// see a disk made from it? Node, the template in memory (CowDisk over it, no store).
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createKernel, loadKernelModule, bundledBoot, readKwsparse, SparseBase, CowDisk } from 'unkernel'

const wasm = join(dirname(createRequire(import.meta.url).resolve('unkernel')), 'unkernel.wasm')
const module = await loadKernelModule(readFileSync(wasm))
const { datadisk } = bundledBoot(module)
console.log('template bytes', datadisk?.length)
const img = await readKwsparse(datadisk)
console.log('image size', img.size, 'block size', img.blockSize, 'stored blocks', img.blocks?.length ?? img.indices?.length, Object.keys(img))
const disk = new CowDisk(SparseBase.fromKwsparse(img))
const vm = await createKernel({ kernel: module, memoryMiB: 256, log: () => {}, disks: [disk] })
const sh = async (cmd) => { const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root' }); console.log(`$ ${cmd} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`) }
await sh('ls /sys/block; cat /proc/partitions; mount | grep -v -E "proc|sys|cgroup|devpts|mqueue"')
await sh('grep -E "ext4|ext2|erofs|vfat|btrfs|xfs|f2fs" /proc/filesystems | tr "\\n" " "')
await sh('dd if=/dev/wda bs=1 skip=1080 count=2 2>/dev/null | od -An -tx1; dd if=/dev/wda bs=1 skip=1024 count=4 2>/dev/null | od -An -tx1; dd if=/dev/wda bs=4 count=1 2>/dev/null | od -An -c')
await sh('mkdir -p /mnt/d && mount /dev/wda /mnt/d && mount | grep wda && df -k /mnt/d && ls -la /mnt/d')
await sh('command -v mkfs.ext4 mke2fs resize2fs mkfs.erofs blkid e2fsck; ls /sbin /usr/sbin | tr "\\n" " " | head -c 600')
await vm.stop()
