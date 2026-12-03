// Spike: unpack OCI layers (whiteouts handled) onto an ext4 disk in the guest, then, in fresh VMs,
// measure time to ready from that ext4 (cold page cache). Needs 05 --download first.
import { createKernel, fetchDistro, directBackend, openDisk, nodeFs } from 'unkernel'
import { readFileSync, writeFileSync, existsSync, openSync, ftruncateSync, closeSync } from 'node:fs'

const which = process.argv[2] ?? 'node-24-alpine'
const runs = Number(process.argv[3] ?? 2)
const ociDir = new URL(`./out/oci/${which}/`, import.meta.url).pathname
if (!existsSync(`${ociDir}config.json`)) throw new Error('run `node 05-oci-sizes.mjs --download` first')
const img = new URL(`./out/${which}.ext4`, import.meta.url).pathname
const config = JSON.parse(readFileSync(`${ociDir}config.json`, 'utf8')).config
const distro = await fetchDistro('alpine')
const mkSh = (vm) => async (cmd, label = cmd) => {
  const t = performance.now()
  const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 1_800_000 })
  const ms = Math.round(performance.now() - t)
  console.log(`$ ${label.split('\n')[0].slice(0, 140)} [exit ${r.exitCode}, ${ms} ms]\n${(r.stdout + r.stderr).trim().slice(-1500)}`)
  return { ...r, ms }
}

if (!existsSync(img)) {
  const fd = openSync(img, 'w'); ftruncateSync(fd, 2 * 1024 ** 3); closeSync(fd)
  const vm = await createKernel({ distro, memoryMiB: 2048, log: () => {}, net: directBackend(), disks: [await openDisk(img)], mounts: { '/oci': nodeFs(ociDir) } })
  const sh = mkSh(vm)
  await sh('apk add -q e2fsprogs && mkfs.ext4 -q -F /dev/wdb && mkdir -p /r && mount /dev/wdb /r && echo formatted')
  const unpack = await sh(`set -e; cd /r
for L in /oci/layer-*.tar.gz; do
  for W in $(tar -tzf "$L" | grep -E '(^|/)\\.wh\\.' || true); do
    D=$(dirname "$W"); B=$(basename "$W")
    if [ "$B" = ".wh..wh..opq" ]; then find "./$D" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
    else rm -rf "./$D/\${B#.wh.}"; fi
  done
  tar -xzpf "$L" --numeric-owner
  find . -name '.wh.*' -exec rm -rf {} + 2>/dev/null || true
done; du -sh /r`, 'unpack OCI layers with whiteouts')
  writeFileSync(`${img}.unpack-ms`, String(unpack.ms))
  // without this the image on the host is left inconsistent: vm.stop() does not flush the guest
  await sh('sync && umount /r && echo flushed')
  await vm.sync()
  await vm.stop()
}

const ENTER = `#!/bin/sh
set -e
R=/c/root
mount --make-rprivate /
mount -t proc proc $R/proc; mount -t sysfs -o ro sysfs $R/sys; mount -t tmpfs -o mode=755 tmpfs $R/dev
for n in null zero full random urandom tty; do touch $R/dev/$n; mount --bind /dev/$n $R/dev/$n; done
mkdir -p $R/dev/pts $R/dev/shm; mount -t devpts -o newinstance,ptmxmode=666 devpts $R/dev/pts; mount -t tmpfs tmpfs $R/dev/shm; mount -t tmpfs tmpfs $R/tmp
ln -s /proc/self/fd $R/dev/fd; echo "127.0.0.1 localhost" > $R/etc/hosts
mkdir -p $R/.old; cd $R; pivot_root . .old; cd /; umount -l /.old; rmdir /.old
exec env -i "$@"
`
for (let run = 1; run <= runs; run++) {
  const vm = await createKernel({ distro, memoryMiB: 2048, log: () => {}, disks: [await openDisk(img, { readOnly: true })], mounts: { '/c/bin': { enter: ENTER } } })
  const sh = mkSh(vm)
  await sh(`set -e; mkdir -p /r /c/rw /c/root; mount -t ext4 -o ro /dev/wdb /r; mount -t tmpfs tmpfs /c/rw; mkdir -p /c/rw/u /c/rw/w
mount -t overlay overlay -o lowerdir=/r,upperdir=/c/rw/u,workdir=/c/rw/w /c/root; echo mounted`, 'mount ext4 rootfs + overlay')
  const env = (config.Env ?? []).map((e) => `'${e}'`).join(' ')
  const isNode = which.startsWith('node')
  const cmd = isNode ? `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"` : 'docker-entrypoint.sh postgres'
  const port = isNode ? 3000 : 5432
  const t0 = performance.now()
  const main = await vm.spawn('sh', ['-c', `unshare -m -p -u -i -f sh /c/bin/enter ${env} POSTGRES_PASSWORD=dev HOME=/root ${cmd}`], { pty: false, user: 'root' })
  let log = ''
  const dec = new TextDecoder()
  main.stdout.pipeTo(new WritableStream({ write: (b) => { log += dec.decode(b) } }))
  main.stderr.pipeTo(new WritableStream({ write: (b) => { log += dec.decode(b) } }))
  let ready = false
  for (let i = 0; i < 1200 && !ready; i++) { try { (await vm.connect(port)).close(); ready = true } catch { await new Promise((r) => setTimeout(r, 100)) } }
  const readyMs = Math.round(performance.now() - t0)
  console.log(JSON.stringify({ image: which, run, ready, readyMs, unpackMs: Number(readFileSync(`${img}.unpack-ms`, 'utf8')) }))
  if (!ready) console.log(log.slice(-3000))
  else if (isNode) console.log('fetch:', await (await vm.fetch('http://localhost:3000/')).text())
  else await sh(`P=$(pgrep -o postgres); nsenter -t $P -m -p -- /usr/local/bin/gosu postgres /usr/local/bin/psql -tAc 'select 1'`, 'psql select 1 via nsenter + gosu')
  await vm.stop()
}
