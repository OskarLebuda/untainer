// Make ext4 images of the same micro-images untainer runs (dist/<image>), for the bare-unkernel
// baseline: the erofs image is put back together from its chunks, mounted in an Alpine VM, and
// copied into a new ext4 image with mkfs.ext4 -d (owners, modes, hard links and xattrs kept).
//   node spikes/18-memory/make-ext4.mjs      writes spikes/out/<image>.ext4
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { createKernel, directBackend, fetchDistro, nodeFs } from 'unkernel';

const root = new URL('../../', import.meta.url).pathname;
const out = `${root}spikes/out/`;
mkdirSync(out, { recursive: true });
const images = ['node-24-alpine', 'postgres-17-alpine'];
for (const name of images) {
  const dir = `${root}dist/${name}/`;
  const manifest = JSON.parse(readFileSync(`${dir}manifest.json`, 'utf8'));
  const layer = manifest.layers[0];
  const index = JSON.parse(readFileSync(`${dir}layers/${layer.digest.slice(7)}.json`, 'utf8'));
  const fd = openSync(`${out}${name}.erofs`, 'w');
  ftruncateSync(fd, layer.size);
  index.chunks.forEach((hash, i) => {
    if (!hash) return;
    const data = zstdDecompressSync(readFileSync(`${dir}chunks/${hash.slice(0, 2)}/${hash}.zst`));
    writeSync(fd, data, 0, data.length, i * index.chunkSize);
  });
  closeSync(fd);
  rmSync(`${out}${name}.ext4`, { force: true });
}
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 2048, net: directBackend(), log: () => {}, mounts: { '/out': nodeFs(out) } });
const sh = async (s) => {
  const r = await vm.exec('/bin/sh', ['-c', s], { user: 'root', timeout: 1_800_000 });
  console.log(`$ ${s.split('\n')[0]} [${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-600)}`);
  if (r.exitCode !== 0) process.exit(1);
};
await sh('apk add -q e2fsprogs && mkfs.ext4 -V 2>&1 | head -1');
for (const name of images) {
  await sh(`set -e; mkdir -p /m/${name}; mount -t erofs -o ro,loop /out/${name}.erofs /m/${name}
size=$(du -sm /m/${name} | cut -f1); size=$((size * 13 / 10 + 64))
cp /dev/null /tmp/x; mkfs.ext4 -q -F -d /m/${name} -L ${name} /tmp/${name}.ext4 \${size}M
cp /tmp/${name}.ext4 /out/${name}.ext4; rm /tmp/${name}.ext4; umount /m/${name}; ls -la /out/${name}.ext4`);
}
await vm.stop();
