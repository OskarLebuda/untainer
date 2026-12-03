// Spike: build erofs images inside the guest (mkfs.erofs from Alpine) and write them to the host.
import { createKernel, fetchDistro, directBackend, nodeFs } from 'unkernel'
import { mkdirSync } from 'node:fs'

const outDir = new URL('./out/', import.meta.url).pathname
mkdirSync(outDir, { recursive: true })
const vm = await createKernel({
  distro: await fetchDistro('alpine'),
  memoryMiB: 2048,
  net: directBackend(),
  mounts: { '/out': nodeFs(outDir) },
  log: () => {},
})
const sh = async (cmd, label = cmd) => {
  const t = performance.now()
  const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 600_000 })
  console.log(`\n$ ${label}  [${Math.round(performance.now() - t)} ms, exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-3000)}`)
  return r
}
await sh('cat /etc/apk/repositories; sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add --no-progress erofs-utils e2fsprogs 2>&1 | tail -3', 'apk add erofs-utils e2fsprogs')
await sh('mkfs.erofs --help 2>&1 | grep -iA8 "compr\\|-z"| head -30; mkfs.erofs -V 2>&1 | head -2')
// a minimal rootfs: Alpine's userland copied from the running root
await sh('rm -rf /tmp/rootfs && mkdir -p /tmp/rootfs && cd / && tar -cf - bin sbin lib usr/bin usr/sbin usr/lib etc | tar -xf - -C /tmp/rootfs && mkdir -p /tmp/rootfs/proc /tmp/rootfs/sys /tmp/rootfs/dev /tmp/rootfs/tmp /tmp/rootfs/run /tmp/rootfs/root && echo hello-from-layer > /tmp/rootfs/etc/untainer-test && du -sh /tmp/rootfs', 'make rootfs')
for (const [name, opt] of [['none', ''], ['lz4', '-zlz4'], ['lz4hc', '-zlz4hc'], ['zstd', '-zzstd'], ['deflate', '-zdeflate']]) {
  await sh(`mkfs.erofs ${opt} -T0 --all-root /tmp/${name}.erofs /tmp/rootfs && ls -l /tmp/${name}.erofs | awk '{print $5}' && cp /tmp/${name}.erofs /out/rootfs-${name}.erofs`, `mkfs.erofs ${name}`)
}
// a tiny "app" layer for multi-lower overlay tests
await sh('rm -rf /tmp/app && mkdir -p /tmp/app/etc /tmp/app/srv && echo app-layer > /tmp/app/srv/index.html && echo overridden > /tmp/app/etc/untainer-test && mkfs.erofs -T0 /tmp/app.erofs /tmp/app && cp /tmp/app.erofs /out/app.erofs && ls -l /out')
// timing on a bigger tree: the whole running root (~Alpine + node later)
await sh('apk add --no-progress nodejs 2>&1 | tail -1; mkdir -p /tmp/big && cd / && tar -cf - bin sbin lib usr etc | tar -xf - -C /tmp/big; du -sh /tmp/big; time mkfs.erofs -zlz4hc -T0 /tmp/big.erofs /tmp/big >/dev/null; time mkfs.erofs -zdeflate -T0 /tmp/bigd.erofs /tmp/big > /dev/null; time mkfs.erofs -T0 /tmp/bign.erofs /tmp/big > /dev/null; ls -l /tmp/big*.erofs', 'mkfs.erofs timing on bigger tree')
// ext4 image fallback
await sh('truncate -s 64M /tmp/data.ext4 && mkfs.ext4 -q -F /tmp/data.ext4 && cp /tmp/data.ext4 /out/data.ext4 && echo ok')
await vm.exec('sync', [], { user: 'root' })
await vm.stop()
