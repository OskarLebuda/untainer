// Spike: does mkfs.erofs --tar --incremental keep a file that a later layer overwrites?
import { createKernel, fetchDistro, directBackend } from 'unkernel'
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, net: directBackend(), log: () => {} })
const sh = async (cmd) => { const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root', timeout: 300000 }); console.log(`$ ${cmd.split('\n')[0].slice(0, 110)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-1500)}`) }
await sh(`sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils`)
await sh(`set -e; mkdir -p /t/l1/etc /t/l2/etc; cd /t
echo one > l1/etc/x; echo keep > l1/etc/y; echo two-longer > l2/etc/x
(cd l1 && tar -cf /t/l1.tar etc); (cd l2 && tar -cf /t/l2.tar etc); echo built tars`)
const U = '-T0 -U00000000-0000-0000-0000-000000000000'
for (const flags of ['', '--aufs', '--aufs --ovlfs-strip=1']) {
  await sh(`cd /t; rm -f i.erofs; mkfs.erofs ${U} --tar=f ${flags} i.erofs l1.tar >/dev/null && mkfs.erofs ${U} --tar=f ${flags} --incremental=data i.erofs l2.tar >/dev/null 2>/tmp/err; echo "flags=[${flags}] exit=$?"; cat /tmp/err | tail -3
mkdir -p /m; mount -t erofs -o ro i.erofs /m && ls -la /m/etc && cat /m/etc/x /m/etc/y; umount /m`)
}
await vm.stop()
