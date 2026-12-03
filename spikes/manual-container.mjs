// Spike: run a process in a container (erofs layers + overlay + namespaces + pivot_root), exit 0.
import { createKernel, fetchDistro, openDisk } from 'unkernel'
import { existsSync, copyFileSync } from 'node:fs'

const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
for (const f of ['rootfs-none.erofs', 'app.erofs', 'data.ext4']) if (!existsSync(out(f))) throw new Error(`missing out/${f}: run \`node 01-mkfs-erofs.mjs\` first`)
copyFileSync(out('data.ext4'), out('upper.ext4'))
const disks = [
  await openDisk(out('rootfs-none.erofs'), { readOnly: true }), // wdb: base layer
  await openDisk(out('app.erofs'), { readOnly: true }),         // wdc: app layer
  await openDisk(out('upper.ext4'), { snapshot: true }),        // wdd: ext4 for a persistent upper (writes stay in memory)
]
const vm = await createKernel({
  distro: await fetchDistro('alpine'),
  disks,
  memoryMiB: 1024,
  log: () => {},
  mounts: {
    '/run/unc/bin': {
      'unc-enter': `#!/bin/sh
# runs inside new mount/pid/uts/ipc namespaces; $1 = container root
set -e
ROOT=$1
mount --make-rprivate /
mount -t proc proc "$ROOT/proc"
mount -t sysfs -o ro sysfs "$ROOT/sys"
mount -t tmpfs -o mode=755 tmpfs "$ROOT/dev"
for n in null zero full random urandom tty; do touch "$ROOT/dev/$n"; mount --bind /dev/$n "$ROOT/dev/$n"; done
mkdir -p "$ROOT/dev/pts" "$ROOT/dev/shm"; mount -t devpts -o newinstance,ptmxmode=666 devpts "$ROOT/dev/pts"; mount -t tmpfs tmpfs "$ROOT/dev/shm"
mount -t tmpfs tmpfs "$ROOT/tmp"
hostname untainer-test
mkdir -p "$ROOT/.oldroot"
cd "$ROOT"
pivot_root . .oldroot
cd /
umount -l /.oldroot
rmdir /.oldroot
shift
exec "$@"
`,
    },
  },
})
const sh = async (cmd) => {
  const r = await vm.exec('sh', ['-c', cmd], { user: 'root' })
  console.log(`$ ${cmd.split('\n')[0].slice(0, 120)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`)
  return r
}
const C = '/run/unc/c/1'
await sh(`set -e
mkdir -p /run/unc/layers/base /run/unc/layers/app ${C}/rw ${C}/root
mount -t erofs -o ro /dev/wdb /run/unc/layers/base
mount -t erofs -o ro /dev/wdc /run/unc/layers/app
mount -t tmpfs -o size=64m tmpfs ${C}/rw
mkdir -p ${C}/rw/upper ${C}/rw/work
mount -t overlay overlay -o lowerdir=/run/unc/layers/app:/run/unc/layers/base,upperdir=${C}/rw/upper,workdir=${C}/rw/work ${C}/root
cat ${C}/root/etc/untainer-test; cat ${C}/root/srv/index.html; echo overlay-ok`)
const inner = 'echo pid=$$ host=$(hostname); cat /etc/untainer-test; ls /; ps; echo written > /etc/new-file; mount | head -3; exit 0'
const r = await sh(`chmod +x /run/unc/bin/unc-enter 2>/dev/null; unshare --mount --pid --uts --ipc --fork sh /run/unc/bin/unc-enter ${C}/root /bin/sh -c '${inner}'`)
await sh(`hostname; ls ${C}/rw/upper/etc; test ! -e /run/unc/layers/app/etc/new-file && echo layer-untouched`)
// ext4 upper
await sh(`set -e; mkdir -p /run/unc/c/2/rw /run/unc/c/2/root; mount -t ext4 /dev/wdd /run/unc/c/2/rw; mkdir -p /run/unc/c/2/rw/upper /run/unc/c/2/rw/work
mount -t overlay overlay -o lowerdir=/run/unc/layers/app:/run/unc/layers/base,upperdir=/run/unc/c/2/rw/upper,workdir=/run/unc/c/2/rw/work /run/unc/c/2/root
unshare --mount --pid --uts --ipc --fork sh /run/unc/bin/unc-enter /run/unc/c/2/root /bin/sh -c 'test ! -e /etc/new-file && echo clean-fs; echo $$'; echo ext4-upper-ok`)
// cleanup
await sh(`umount ${C}/root && umount ${C}/rw && umount /run/unc/c/2/root && umount /run/unc/c/2/rw && echo unmounted`)
await vm.stop()
console.log('container exit code', r.exitCode)
process.exit(r.exitCode)
