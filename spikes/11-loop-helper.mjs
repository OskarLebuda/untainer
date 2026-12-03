// Spike: a tiny MIT helper (packages/untainer/guest/unc-helper.c, built with zig cc) instead of util-linux losetup.
// Checks: direct-io loop over a file on 9p, erofs mounted, autoclear on umount and on a failed mount.
import { createKernel, fetchDistro } from 'unkernel'
import { readFileSync, existsSync } from 'node:fs'

const dir = new URL('./', import.meta.url).pathname
if (!existsSync(`${dir}out/node-24-alpine.erofs`)) throw new Error('missing out/node-24-alpine.erofs: run 08-lazy.mjs first')
const bytes = readFileSync(`${dir}out/node-24-alpine.erofs`)
const notErofs = new Uint8Array(1 << 20)
const file = (b) => ({ type: 'file', mode: 0o444, size: b.length, uid: 0, gid: 0, mtimeMs: 0 })
const files = { 'layer.erofs': bytes, 'junk.img': notErofs }
const layer = {
  getattr: (p) => p === '/' ? { type: 'dir', mode: 0o755, uid: 0, gid: 0 } : file(files[p.slice(1)]),
  readdir: () => Object.keys(files).map((name) => ({ name, type: 'file' })),
  open: (p) => { const b = files[p.slice(1)]; return { read: (off, len) => b.subarray(off, Math.min(off + len, b.length)) } },
}
const helper = readFileSync(`${dir}../packages/untainer/guest/unc-helper.aarch64`)
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, log: () => {},
  mounts: { '/run/unc/bin': { 'unc-helper': helper }, '/run/unc/img': { fs: layer, readOnly: true } } })
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root' }); console.log(`$ ${cmd.slice(0, 150)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim()}`); return r }
// object-tree files are 0644: copy the helper to tmpfs and make it executable
await sh('install -m 755 /run/unc/bin/unc-helper /run/unc-helper && ls -l /run/unc-helper')
await sh('mkdir -p /l && D=$(/run/unc-helper loop /run/unc/img/layer.erofs /l) && echo dev=$D dio=$(cat /sys/block/${D#/dev/}/loop/dio) ro=$(cat /sys/block/${D#/dev/}/ro) autoclear=$(cat /sys/block/${D#/dev/}/loop/autoclear) && chroot /l /usr/local/bin/node --version')
await sh('umount /l && sleep 0.2; cat /sys/block/loop0/loop/backing_file 2>&1 || echo autoclear-on-umount-ok')
await sh('mkdir -p /j; /run/unc-helper loop /run/unc/img/junk.img /j; echo exit=$?; sleep 0.2; for d in /sys/block/loop*; do cat $d/loop/backing_file 2>/dev/null; done; echo no-leftover-devices-checked')
await sh('/run/unc-helper loop /nonexistent /l; echo exit=$?; /run/unc-helper; echo exit=$?')
await vm.stop()
