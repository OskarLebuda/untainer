// Spike: does the container path work on unkernel's bundled base shell, without any distro image?
import { createKernel } from 'unkernel'
import { readFileSync, existsSync } from 'node:fs'

const dir = new URL('./', import.meta.url).pathname
for (const f of ['out/rootfs-none.erofs', 'out/app.erofs', '../packages/untainer/guest/unc-helper.aarch64']) if (!existsSync(dir + f)) throw new Error(`missing ${f}`)
const fileFs = (files) => ({
  getattr: (p) => p === '/' ? { type: 'dir', mode: 0o755, uid: 0, gid: 0 } : { type: 'file', mode: 0o444, size: files[p.slice(1)].length, uid: 0, gid: 0, mtimeMs: 0 },
  readdir: () => Object.keys(files).map((name) => ({ name, type: 'file' })),
  open: (p) => { const b = files[p.slice(1)]; return { read: (off, len) => b.subarray(off, Math.min(off + len, b.length)) } },
})
const t0 = performance.now()
const vm = await createKernel({ memoryMiB: 512, log: () => {},
  mounts: {
    '/run/unc/bin': { 'unc-helper': readFileSync(dir + '../packages/untainer/guest/unc-helper.aarch64') },
    '/run/unc/img': { fs: fileFs({ 'base.erofs': readFileSync(dir + 'out/rootfs-none.erofs'), 'app.erofs': readFileSync(dir + 'out/app.erofs') }), readOnly: true },
  } })
console.log('boot without distro ms', Math.round(performance.now() - t0))
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root' }); console.log(`$ ${cmd.split('\n')[0].slice(0, 140)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`); return r }
await sh('uname -m; cat /proc/cmdline; mount | head -5; id; ls /sys/block')
await sh('for t in sh unshare nsenter pivot_root mount umount install chroot env hostname kill cat mkdir ln; do printf "%s=%s " $t "$(command -v $t)"; done; echo; busybox 2>&1 | head -1')
await sh('grep -E "erofs|overlay|9p|tmpfs|cgroup2" /proc/filesystems | tr "\\n" " "; ls /dev/loop-control /dev/loop0 2>&1')
const r = await sh(`set -e
install -m 755 /run/unc/bin/unc-helper /run/unc-helper
mkdir -p /run/unc/layers/base /run/unc/layers/app /run/unc/c/1/rw /run/unc/c/1/root
/run/unc-helper loop /run/unc/img/base.erofs /run/unc/layers/base
/run/unc-helper loop /run/unc/img/app.erofs /run/unc/layers/app
mount -t tmpfs tmpfs /run/unc/c/1/rw; mkdir -p /run/unc/c/1/rw/u /run/unc/c/1/rw/w
mount -t overlay overlay -o lowerdir=/run/unc/layers/app:/run/unc/layers/base,upperdir=/run/unc/c/1/rw/u,workdir=/run/unc/c/1/rw/w /run/unc/c/1/root
cat > /run/enter <<'SH'
set -e
R=$1; shift
mount --make-rprivate /
mount -t proc proc $R/proc; mount -t tmpfs -o mode=755 tmpfs $R/dev; mount -t tmpfs tmpfs $R/tmp
for n in null zero; do touch $R/dev/$n; mount --bind /dev/$n $R/dev/$n; done
hostname c1; mkdir -p $R/.old; cd $R; pivot_root . .old; cd /; umount -l /.old; rmdir /.old
exec "$@"
SH
unshare -m -p -u -i -f sh /run/enter /run/unc/c/1/root /bin/sh -c 'echo pid=$$ host=$(hostname) $(cat /etc/untainer-test) $(cat /srv/index.html); exit 0'
echo cgroup: $(cat /sys/fs/cgroup/cgroup.controllers)`)
console.log('container path on base shell:', r.exitCode === 0 ? 'OK' : 'FAILED')
await vm.stop()
process.exit(r.exitCode)
