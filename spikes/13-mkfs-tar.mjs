// Spike: can mkfs.erofs (erofs-utils from Alpine) build the image straight from OCI layer tars,
// applying whiteouts and merging layers, without unpacking onto a disk?
import { createKernel, fetchDistro, directBackend } from 'unkernel'

const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, net: directBackend(), log: () => {} })
const sh = async (cmd) => {
  const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root', timeout: 300000 })
  console.log(`$ ${cmd.split('\n')[0].slice(0, 150)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-2500)}`)
  return r
}
await sh(`sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils; mkfs.erofs -V 2>&1 | head -1`)
await sh(`mkfs.erofs --help 2>&1 | grep -iE -A2 "tar|aufs|ovlfs|incremental|clean|gzip|headerball" | head -40`)
// two OCI-style layers: the second deletes /a, makes /dir opaque and adds /dir/d, owned by uid 1000
await sh(`set -e
mkdir -p /t/l1/dir /t/l2/dir && cd /t
echo a > l1/a; echo b > l1/dir/b; echo c > l1/dir/c; echo keep > l1/keep; chown 1000:1000 l1/keep; chmod 640 l1/keep
touch l2/.wh.a; touch l2/dir/.wh..wh..opq; echo d > l2/dir/d
(cd l1 && tar -cf /t/l1.tar .); (cd l2 && tar -cf /t/l2.tar .)
tar -tvf l2.tar`)
const U = '-T0 -U00000000-0000-0000-0000-000000000000'
const check = (img) => `mkdir -p /m && mount -t erofs -o ro ${img} /m && echo "--- ls -lan:" && ls -lanR /m | grep -v '^total'; echo "--- whiteout-like entries:"; find /m -name '.wh.*' -o -type c | head; umount /m`
// A: one image per layer tar, whiteouts kept as overlayfs whiteouts (--aufs), stacked with overlay
await sh(`set -e; cd /t; time mkfs.erofs ${U} --tar=f --aufs l1.erofs l1.tar > /dev/null; mkfs.erofs ${U} --tar=f --aufs l2.erofs l2.tar > /dev/null
mkdir -p /o/1 /o/2 /o/m; mount -t erofs -o ro l1.erofs /o/1; mount -t erofs -o ro l2.erofs /o/2
mount -t overlay overlay -o ro,lowerdir=/o/2:/o/1 /o/m; echo "overlay of per-layer images:"; ls -laR /o/m | grep -v '^total'; umount /o/m /o/2 /o/1`)
// B: incremental build: layer 2 applied onto the image of layer 1, flattened into one image
await sh(`set -e; cd /t; rm -f flat.erofs; mkfs.erofs ${U} --tar=f --aufs flat.erofs l1.tar > /dev/null
mkfs.erofs ${U} --tar=f --aufs --incremental=data flat.erofs l2.tar > /dev/null 2>&1 && echo incremental-ok || echo incremental-failed
${check('flat.erofs')}`)
// C: from stdin, and with --ovlfs-strip to drop whiteouts in a merged image
await sh(`set -e; cd /t; rm -f flat2.erofs; cat l1.tar | mkfs.erofs ${U} --tar=f flat2.erofs > /dev/null && echo stdin-ok
mkfs.erofs ${U} --tar=f --aufs --ovlfs-strip=1 --incremental=data flat2.erofs l2.tar > /dev/null 2>&1 && echo strip-ok || echo strip-failed
${check('flat2.erofs')}`)
// determinism of the tar path
await sh(`cd /t; for i in 1 2; do rm -f d$i.erofs; mkfs.erofs ${U} --tar=f --aufs d$i.erofs l1.tar >/dev/null; mkfs.erofs ${U} --tar=f --aufs --incremental=data d$i.erofs l2.tar >/dev/null 2>&1; done; sha256sum d1.erofs d2.erofs`)
await vm.stop()
