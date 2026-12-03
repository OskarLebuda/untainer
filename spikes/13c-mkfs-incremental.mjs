// Spike: mkfs.erofs --tar --incremental on real layers (node:24-alpine). The second layer leaves the
// image inconsistent: reads fail with EUCLEAN ("Data consistency error"), and later steps refuse it.
// Needs out/tars-node-24-alpine/ from 14-tar-vs-unpack.mjs.
import { createKernel, fetchDistro, directBackend, nodeFs } from 'unkernel'
import { existsSync } from 'node:fs'

const tars = new URL('./out/tars-node-24-alpine/', import.meta.url).pathname
if (!existsSync(tars)) throw new Error('missing out/tars-node-24-alpine: run 14-tar-vs-unpack.mjs first')
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, net: directBackend(), log: () => {}, mounts: { '/tars': nodeFs(tars) } })
const sh = async (cmd) => { const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root', timeout: 600000 }); console.log(`$ ${cmd.split('\n')[0].slice(0, 100)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-1500)}`) }
await sh(`sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils; mkfs.erofs -V | head -1`)
const U = '-T0 -U00000000-0000-0000-0000-000000000000'
for (const flags of ['--aufs --ovlfs-strip=1', '']) for (let i = 1; i <= 4; i++) {
  await sh(`mkfs.erofs ${U} --tar=f ${flags} ${i > 1 ? '--incremental=data' : ''} /tmp/i.erofs /tars/layer-0${i}.tar > /dev/null 2>/tmp/e; echo "flags [${flags}] step ${i} exit $?"; grep -v EXPERIMENTAL /tmp/e | tail -1
fsck.erofs /tmp/i.erofs > /tmp/f 2>&1; echo "fsck.erofs exit $?"; grep -iE "err|corrupt|invalid|fail" /tmp/f | head -3
mkdir -p /m; mount -t erofs -o ro /tmp/i.erofs /m && { echo "entries: $(find /m 2>/dev/null | wc -l)"; ls /m/etc/passwd 2>&1; }; umount /m`)
}
await vm.stop()
