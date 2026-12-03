// Spike: boot Alpine in Node and dump basic kernel facts.
import { createKernel, fetchDistro } from 'unkernel'
import pkg from 'unkernel/package.json' with { type: 'json' }

const t0 = performance.now()
const distro = await fetchDistro('alpine')
const vm = await createKernel({ distro, memoryMiB: 1024, log: () => {} })
const tBoot = performance.now() - t0
const sh = async (cmd) => {
  const r = await vm.exec('sh', ['-c', cmd], { user: 'root' })
  return (r.stdout + r.stderr).trim()
}
console.log('unkernel', pkg.version, 'node', process.version, 'boot+first exec ms', Math.round(tBoot))
for (const cmd of [
  'uname -a',
  'uname -m',
  'cat /etc/alpine-release',
  'cat /proc/filesystems | tr "\\n" " "',
  'ls /sys/block',
  'cat /proc/cmdline',
  'mount',
  'ls /proc/self/ns',
  'cat /sys/fs/cgroup/cgroup.controllers 2>&1; mount | grep cgroup',
  'which unshare nsenter pivot_root mkfs.erofs mkfs.ext4 mount; busybox | head -3',
  'zcat /proc/config.gz 2>/dev/null | grep -E "EROFS|OVERLAY|NAMESPACES|_NS=|CGROUP|FANOTIFY|USERFAULTFD|ZSTD|LZ4" | head -60',
]) console.log(`\n$ ${cmd}\n${await sh(cmd)}`)
await vm.exec('poweroff', [], { user: 'root' }).catch(() => {})
await vm.stop()
