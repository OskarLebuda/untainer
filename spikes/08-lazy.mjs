// Spike: how much of an image does startup touch? erofs (uncompressed) from the unpacked OCI rootfs,
// served lazily either as a BlockDevice or as a file on a 9p mount + loop. Reports chunks touched and their zstd size.
import { createKernel, fetchDistro, directBackend, openDisk, nodeFs, BaseDisk } from 'unkernel'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { zstdCompressSync } from 'node:zlib'

const which = process.argv[2] ?? 'node-24-alpine'
const mode = process.argv[3] ?? 'block'
const CH = 262144
const out = new URL('./out/', import.meta.url).pathname
const erofs = `${out}${which}.erofs`
const config = JSON.parse(readFileSync(`${out}oci/${which}/config.json`, 'utf8')).config

if (!existsSync(erofs)) {
  const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, net: directBackend(), log: () => {},
    disks: [await openDisk(`${out}${which}.ext4`, { readOnly: true })], mounts: { '/out': nodeFs(out) } })
  const r = await vm.exec('sh', ['-c', `sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils; mkdir -p /r && mount -t ext4 -o ro,noload /dev/wdb /r; U=-U00000000-0000-0000-0000-000000000001; time mkfs.erofs -T0 $U --exclude-path=/r/lost+found /tmp/img.erofs /r >/dev/null 2>&1; mkfs.erofs -T0 $U --exclude-path=/r/lost+found /tmp/img2.erofs /r >/dev/null 2>&1; sha256sum /tmp/img.erofs /tmp/img2.erofs; ls -l /tmp/img.erofs; cp /tmp/img.erofs /out/${which}.erofs && sync && echo copied`], { user: 'root', timeout: 900000 })
  console.log(r.stdout, r.stderr)
  await vm.stop()
}

const bytes = readFileSync(erofs)
const nChunks = Math.ceil(bytes.length / CH)
const touched = []          // chunk indices in first-read order
const seen = new Set()
const note = (off, len) => { for (let c = Math.floor(off / CH); c <= Math.floor((off + len - 1) / CH); c++) if (!seen.has(c)) { seen.add(c); touched.push(c) } }
let reads = 0
const base = { size: Math.ceil(bytes.length / 4096) * 4096, identity: `spike:${which}`, read(off, len) { reads++; note(off, len); const o = new Uint8Array(len); o.set(bytes.subarray(off, off + len)); return Promise.resolve(o) } }
const fsImg = {
  getattr: (p) => p === '/' ? { type: 'dir', mode: 0o755, uid: 0, gid: 0 } : { type: 'file', mode: 0o444, size: bytes.length, uid: 0, gid: 0, mtimeMs: 0 },
  readdir: () => [{ name: 'layer.erofs', type: 'file' }],
  open: () => ({ async read(off, len) { reads++; note(off, Math.min(len, bytes.length - off)); return bytes.subarray(off, Math.min(off + len, bytes.length)) } }),
}
const tBoot = performance.now()
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, log: () => {},
  ...(mode === 'block' ? { disks: [new BaseDisk(base)] } : { mounts: { '/run/unc/img': fsImg } }) })
const bootMs = Math.round(performance.now() - tBoot)
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 600000 }); if (r.exitCode) console.log(cmd, r.stdout, r.stderr); return r }
const t0 = performance.now()
const dev = mode === 'block' ? '/dev/wdb' : '-o loop /run/unc/img/layer.erofs'
await sh(`set -e; mkdir -p /l /c/rw /c/root; mount -t erofs -o ro ${dev} /l; mount -t tmpfs tmpfs /c/rw; mkdir -p /c/rw/u /c/rw/w
mount -t overlay overlay -o lowerdir=/l,upperdir=/c/rw/u,workdir=/c/rw/w /c/root
cat > /c/enter <<'SH'
#!/bin/sh
set -e
R=/c/root
mount --make-rprivate /
mount -t proc proc $R/proc; mount -t sysfs -o ro sysfs $R/sys; mount -t tmpfs -o mode=755 tmpfs $R/dev
for n in null zero full random urandom tty; do touch $R/dev/$n; mount --bind /dev/$n $R/dev/$n; done
mkdir -p $R/dev/pts $R/dev/shm; mount -t devpts -o newinstance,ptmxmode=666 devpts $R/dev/pts; mount -t tmpfs tmpfs $R/dev/shm; mount -t tmpfs tmpfs $R/tmp
ln -s /proc/self/fd $R/dev/fd; echo "127.0.0.1 localhost" > $R/etc/hosts
mkdir -p $R/.old; cd $R; pivot_root . .old; cd /; umount -l /.old; rmdir /.old
exec env -i "$@"
SH
chmod +x /c/enter`)
const mountMs = Math.round(performance.now() - t0)
const env = (config.Env ?? []).map((e) => `'${e}'`).join(' ')
const cmd = which.startsWith('node') ? `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"` : 'docker-entrypoint.sh postgres'
const port = which.startsWith('node') ? 3000 : 5432
await vm.spawn('sh', ['-c', `unshare -m -p -u -i -f /c/enter ${env} POSTGRES_PASSWORD=dev HOME=/root ${cmd}`], { pty: false, user: 'root' }).then((p) => { p.stdout.cancel(); p.stderr.cancel() })
let ready = false
for (let i = 0; i < 1200 && !ready; i++) { try { (await vm.connect(port)).close(); ready = true } catch { await new Promise((r) => setTimeout(r, 100)) } }
const readyMs = Math.round(performance.now() - t0)
const mem = Object.fromEntries((await sh('grep -E "^(MemAvailable|Cached|Buffers):" /proc/meminfo')).stdout.trim().split('\n').map((l) => { const [k, v] = l.split(/:\s+/); return [k, Number.parseInt(v)] }))
let z = 0
for (const c of touched) { const chunk = bytes.subarray(c * CH, (c + 1) * CH); if (chunk.some((b) => b)) z += zstdCompressSync(chunk).length }
let zAll = 0
for (let c = 0; c < nChunks; c++) { const chunk = bytes.subarray(c * CH, (c + 1) * CH); if (chunk.some((b) => b)) zAll += zstdCompressSync(chunk).length }
const ociBytes = JSON.parse(readFileSync(`${out}oci/${which}/manifest.json`, 'utf8')).layers.reduce((a, l) => a + l.size, 0)
console.log(JSON.stringify({ image: which, mode, ready, bootMs, mountMs, readyMs, reads, erofsBytes: bytes.length, chunks: nChunks, chunksTouched: touched.length,
  touchedZstdBytes: z, allChunksZstdBytes: zAll, ociCompressedBytes: ociBytes, coldFraction: +(z / ociBytes).toFixed(3), guestMemKiB: mem, hostRssMiB: Math.round(process.memoryUsage().rss / 2 ** 20) }))
await vm.stop()
