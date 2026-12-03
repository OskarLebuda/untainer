// Spike: build an image from its layer tars (one erofs per layer, overlayfs merge, one mkfs.erofs)
// and compare the result with the tree computed from the tars (15-tar-reference.py): xattrs
// (security.capability), hard link groups, devices and FIFOs, mtimes, root mode, and no
// trusted.overlay.* left behind.
//
//   node 15-extended-compare.mjs synth                 synthetic layers with every hard case
//   node 15-extended-compare.mjs node-24-alpine        layers from 14-tar-vs-unpack.mjs
import { createKernel, fetchDistro, directBackend, nodeFs } from 'unkernel'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'

const which = process.argv[2] ?? 'synth'
const here = new URL('./', import.meta.url).pathname
const tars = `${here}out/tars-${which}/`
if (which === 'synth') {
  mkdirSync(tars, { recursive: true })
  execFileSync('python3', [`${here}15-tar-reference.py`, 'synth', tars])
} else if (!existsSync(tars)) throw new Error(`missing ${tars}: run 14-tar-vs-unpack.mjs ${which} first`)
const layers = readdirSync(tars).filter((f) => f.endsWith('.tar')).sort()
const expected = JSON.parse(execFileSync('python3', [`${here}15-tar-reference.py`, 'expect', ...layers.map((f) => tars + f)], { maxBuffer: 1 << 28 }).toString())

// the root comes from the topmost layer with an entry for "./"; without one: 0755, root, mtime 0
const root = expected.tree['/'] ?? { type: 'dir', mode: '0o755', uid: 0, gid: 0, mtime: 0, xattrs: {} }
expected.tree['/'] = root

const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, net: directBackend(), log: () => {}, mounts: { '/tars': nodeFs(tars) } })
const sh = async (cmd) => {
  const r = await vm.exec('/bin/sh', ['-c', cmd], { user: 'root', timeout: 900000, maxBuffer: 1 << 28 })
  if (r.exitCode) throw new Error(`${cmd.slice(0, 200)}\n${r.stderr}`)
  return r.stdout
}
await sh(`sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q erofs-utils attr`)
// BREAK=mtime|xattrs|hardlinks builds the result wrongly on purpose, to show the comparison catches it
const breakWith = process.env.BREAK
const finalMkfs = {
  mtime: 'mkfs.erofs -T0 -U00000000-0000-0000-0000-000000000000 /tmp/result.erofs /tmp/merged > /dev/null',
  xattrs: 'mkfs.erofs -T0 -U00000000-0000-0000-0000-000000000000 --mkfs-time -x -1 /tmp/result.erofs /tmp/merged > /dev/null',
  hardlinks: 'cp -a /tmp/merged /tmp/copy && for f in $(find /tmp/copy -type f -links +1); do cp -p "$f" "$f.x" && mv "$f.x" "$f"; done && mkfs.erofs -T0 -U00000000-0000-0000-0000-000000000000 --mkfs-time /tmp/result.erofs /tmp/copy > /dev/null',
}[breakWith] ?? 'mkfs.erofs -T0 -U00000000-0000-0000-0000-000000000000 --mkfs-time /tmp/result.erofs /tmp/merged > /dev/null'
const t0 = performance.now()
const perLayer = layers.map((f, i) => `mkfs.erofs -T0 -U00000000-0000-0000-0000-000000000000 --mkfs-time --tar=f --aufs /tmp/l${i}.erofs /tars/${f} > /dev/null; mkdir -p /tmp/m${i}; mount -t erofs -o ro /tmp/l${i}.erofs /tmp/m${i}`).join('\n')
const lower = layers.map((_, i) => `/tmp/m${i}`).toReversed().join(':')
await sh(`set -e
${perLayer}
mkdir -p /tmp/merged /tmp/ovl; mount -t tmpfs tmpfs /tmp/ovl; mkdir /tmp/ovl/u /tmp/ovl/w
mount -t overlay overlay -o lowerdir=${lower},upperdir=/tmp/ovl/u,workdir=/tmp/ovl/w /tmp/merged
chown ${root.uid}:${root.gid} /tmp/merged; chmod ${root.mode.slice(2)} /tmp/merged; touch -d @${root.mtime} /tmp/merged
${finalMkfs}
mkdir -p /r; mount -t erofs -o ro /tmp/result.erofs /r`)
const buildMs = Math.round(performance.now() - t0)
const imageBytes = Number((await sh('stat -c %s /tmp/result.erofs')).trim())

// the result as the guest sees it
const lines = await sh(`cd /r && find . | while IFS= read -r f; do
  t=$(stat -c %F "$f"); s=$(stat -c '%a %u %g %Y %s %i %h %t %T' "$f")
  case "$t" in
    "regular file"|"regular empty file") extra=$(md5sum < "$f" | cut -c1-32) ;;
    "symbolic link") extra=$(readlink "$f") ;;
    *) extra=- ;;
  esac
  printf '%s\\t%s\\t%s\\t%s\\n' "$f" "$t" "$s" "$extra"
done`)
const xattrDump = await sh('getfattr -R -h -d -m - -e hex --absolute-names /r 2>/dev/null || true')
const xattrs = {}
let current
for (const line of xattrDump.split('\n')) {
  if (line.startsWith('# file: ')) current = line.slice(8).replace(/^\/r/, '') || '/'
  else if (line.includes('=') && current) (xattrs[current] ??= {})[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 3)
}
const kinds = { directory: 'dir', 'regular file': 'file', 'regular empty file': 'file', 'symbolic link': 'symlink', 'character special file': 'char', 'block special file': 'block', fifo: 'fifo' }
const actual = {}
const inodes = {}
for (const line of lines.trim().split('\n')) {
  const [rel, type, stat, extra] = line.split('\t')
  const [mode, uid, gid, mtime, size, ino, nlink, major, minor] = stat.split(' ')
  const path = rel === '.' ? '/' : rel.slice(1)
  const kind = kinds[type] ?? type
  actual[path] = {
    type: kind, mode: `0o${mode}`, uid: Number(uid), gid: Number(gid), mtime: Number(mtime),
    size: kind === 'file' ? Number(size) : null, md5: kind === 'file' ? extra : null,
    link: kind === 'symlink' ? extra : null,
    dev: kind === 'char' || kind === 'block' ? `${parseInt(major, 16)}:${parseInt(minor, 16)}` : null,
    xattrs: Object.fromEntries(Object.entries(xattrs[path] ?? {})),
  }
  if (kind === 'file' && Number(nlink) > 1) (inodes[ino] ??= []).push(path)
}
const actualGroups = Object.values(inodes).map((g) => g.sort()).sort()

const problems = []
for (const [path, e] of Object.entries(expected.tree)) {
  const a = actual[path]
  if (!a) { problems.push(`missing ${path}`); continue }
  for (const key of ['type', 'mode', 'uid', 'gid', 'mtime', 'size', 'md5', 'link', 'dev']) {
    // a directory's mtime changes when overlayfs or mkfs touch it; only files and links must keep theirs
    if (key === 'mtime' && e.type === 'dir' && path !== '/') continue
    if (JSON.stringify(e[key] ?? null) !== JSON.stringify(a[key] ?? null)) problems.push(`${path} ${key}: expected ${JSON.stringify(e[key])}, got ${JSON.stringify(a[key])}`)
  }
  if (JSON.stringify(e.xattrs) !== JSON.stringify(a.xattrs)) problems.push(`${path} xattrs: expected ${JSON.stringify(e.xattrs)}, got ${JSON.stringify(a.xattrs)}`)
}
for (const path of Object.keys(actual)) if (!expected.tree[path]) problems.push(`unexpected ${path}`)
if (JSON.stringify(actualGroups) !== JSON.stringify(expected.hardlinkGroups)) problems.push(`hard link groups: expected ${JSON.stringify(expected.hardlinkGroups)}, got ${JSON.stringify(actualGroups)}`)
const overlayXattrs = Object.entries(xattrs).flatMap(([p, x]) => Object.keys(x).filter((k) => k.startsWith('trusted.overlay.')).map((k) => `${p} ${k}`))
const dirMtimes = Object.entries(expected.tree).filter(([p, e]) => e.type === 'dir' && p !== '/' && actual[p] && actual[p].mtime !== e.mtime).length

const count = (pred) => Object.values(expected.tree).filter(pred).length
const linkedBytes = expected.hardlinkGroups.reduce((sum, g) => sum + (g.length - 1) * (expected.tree[g[0]].size ?? 0), 0)
console.log(JSON.stringify({
  image: which, broken: breakWith ?? null, layers: layers.length, entries: Object.keys(expected.tree).length, buildMs, imageBytes,
  covered: {
    xattrs: count((e) => Object.keys(e.xattrs).length > 0),
    capabilities: count((e) => 'security.capability' in e.xattrs),
    hardlinkGroups: expected.hardlinkGroups.length,
    bytesSavedByHardlinks: linkedBytes,
    devices: count((e) => e.type === 'char' || e.type === 'block'), fifos: count((e) => e.type === 'fifo'),
    rootFromTar: root !== undefined && JSON.stringify(root) !== JSON.stringify({ type: 'dir', mode: '0o755', uid: 0, gid: 0, mtime: 0, xattrs: {} }),
  },
  trustedOverlayXattrs: overlayXattrs.length, directoriesWithChangedMtime: dirMtimes,
  problems: problems.length, firstProblems: problems.slice(0, 15),
}, null, 1))
await vm.stop()
