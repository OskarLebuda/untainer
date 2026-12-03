// Spike: build the erofs image of a real OCI image straight from its layer tars (decompressed on the
// host, mkfs.erofs --tar in the guest, one incremental step per layer) and compare it file by file
// with the image built by unpacking the layers onto ext4 (06-baseline).
// Needs out/oci/<image>/ from `05-oci-sizes.mjs --download` and out/<image>.ext4 from 06-baseline.mjs.
import { createKernel, fetchDistro, directBackend, nodeFs, openDisk } from 'unkernel'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

const which = process.argv[2] ?? 'node-24-alpine'
const out = new URL('./out/', import.meta.url).pathname
const oci = `${out}oci/${which}/`
for (const p of [oci, `${out}${which}.ext4`]) if (!existsSync(p)) throw new Error(`missing ${p}`)
const tars = `${out}tars-${which}/`
mkdirSync(tars, { recursive: true })
const layers = readdirSync(oci).filter((f) => f.startsWith('layer-')).sort()
const t0 = performance.now()
for (const f of layers) writeFileSync(tars + f.replace('.gz', ''), gunzipSync(readFileSync(oci + f)))
const hostGunzipMs = Math.round(performance.now() - t0)

const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, net: directBackend(), log: () => {},
  mounts: { '/tars': nodeFs(tars) }, disks: [await openDisk(`${out}${which}.ext4`, { readOnly: true })] })
const sh = async (cmd, quiet) => { const t = performance.now(); const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root', timeout: 900000 }); const ms = Math.round(performance.now() - t); if (!quiet || r.exitCode) console.log(`$ ${cmd.split('\n')[0].slice(0, 120)} [exit ${r.exitCode}, ${ms} ms]\n${(r.stdout + r.stderr).trim().slice(-3000)}`); return { ...r, ms } }
await sh(`sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils`, true)
const U = '-T0 -U00000000-0000-0000-0000-000000000000'
// mkfs.erofs --incremental corrupts real layers (13b); instead: one erofs image per layer tar
// (whiteouts kept as overlayfs whiteouts), stacked with overlayfs, then one mkfs.erofs of the merge
const perLayer = layers.map((f, i) => `mkfs.erofs ${U} --tar=f --aufs /tmp/l${i}.erofs /tars/${f.replace('.gz', '')} > /dev/null && mkdir -p /tmp/m${i} && mount -t erofs -o ro /tmp/l${i}.erofs /tmp/m${i}`).join('\n')
const lower = layers.map((_, i) => `/tmp/m${i}`).toReversed().join(':')
const build = await sh(`set -e\n${perLayer}\nmkdir -p /tmp/merged /tmp/ovl && mount -t tmpfs tmpfs /tmp/ovl && mkdir /tmp/ovl/u /tmp/ovl/w
mount -t overlay overlay -o lowerdir=${lower},upperdir=/tmp/ovl/u,workdir=/tmp/ovl/w /tmp/merged
# layers rarely carry an entry for "./", and mkfs.erofs --tar then makes the root 0777; Docker's is 0755
chmod 755 /tmp/merged
mkfs.erofs ${U} /tmp/tar.erofs /tmp/merged > /dev/null\nls -l /tmp/tar.erofs`)
// listing: path, type, mode, uid, gid, size, link target, and an md5 of each regular file
const listing = (dir) => `cd ${dir} && find . ! -path ./lost+found ! -path './lost+found/*' | sort | while IFS= read -r f; do
  if [ -L "$f" ]; then echo "$f L $(stat -c '%a %u %g' "$f") -> $(readlink "$f")";
  elif [ -f "$f" ]; then echo "$f F $(stat -c '%a %u %g %s' "$f") $(md5sum < "$f" | cut -c1-32)";
  else echo "$f $(stat -c '%F %a %u %g' "$f" | sed 's/ /_/')"; fi
done`
await sh(`set -e; mkdir -p /a /b; mount -t erofs -o ro /tmp/tar.erofs /a; mount -t ext4 -o ro,noload /dev/wdb /b
(${listing('/a')}) > /tmp/a.txt; (${listing('/b')}) > /tmp/b.txt; wc -l /tmp/a.txt /tmp/b.txt`)
const diff = await sh(`diff /tmp/b.txt /tmp/a.txt | head -40; echo "differing lines: $(diff /tmp/b.txt /tmp/a.txt | grep -c '^[-+][./]')"`)
const whiteouts = (await sh(`for t in /tars/*.tar; do tar -tf $t; done | grep -c '\\.wh\\.' || true`, true)).stdout.trim()
console.log(JSON.stringify({ image: which, layers: layers.length, whiteoutEntries: Number(whiteouts), hostGunzipMs, mkfsTarMs: build.ms }))
await vm.stop()
