// Which files the start of node:24-alpine reads: profile a built image (its first layer), map the
// 4 KiB blocks the start read to the files of its erofs image, and print the files by blocks read.
//   node spikes/22-layout/reads.ts dist/node-24-alpine-boot
import { readFileSync } from 'node:fs';
import { readErofs } from '../../packages/untainer/src/build/erofs.ts';
import { unpackLayer } from '../../packages/untainer/src/build/pack.ts';
import { profileImage } from '../../packages/untainer/src/build/profile.ts';

const dir = process.argv[2] ?? 'dist/node-24-alpine-boot';
const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
const profile = await profileImage(dir, {}, [
  'node',
  '-e',
  "require('http').createServer((q,s)=>s.end('ok')).listen(3000)",
]);
const image = readErofs(await unpackLayer(dir, manifest.layers[0]));
const owner = new Map<number, string>();
for (const e of image.entries) {
  for (let b = 0; b < e.blocks.count; b++) owner.set(e.blocks.start + b, e.path);
  for (const [i, a] of (e.chunks?.addresses ?? []).entries()) {
    const length = Math.min(e.chunks!.blocks, Math.ceil((e.size - i * e.chunks!.blocks * 4096) / 4096));
    for (let k = 0; a >= 0 && k < length; k++) owner.set(a + k, e.path);
  }
}
const blocks = profile.blockOrder[0]!;
const files = new Map<string, number>();
let metadata = 0;
for (const b of blocks) {
  const f = owner.get(b);
  if (f) files.set(f, (files.get(f) ?? 0) + 1);
  else metadata++;
}
console.log(
  `${profile.readOrder[0]!.length} chunks, ${blocks.length} blocks read (${((blocks.length * 4096) / 1e6).toFixed(1)} MB): ${blocks.length - metadata} of file data, ${metadata} of metadata`,
);
const size = new Map(image.entries.map((e) => [e.path, e.size]));
for (const [f, n] of [...files].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${f}: ${n} blocks read (${((n * 4096) / 1e6).toFixed(1)} MB) of ${(size.get(f)! / 1e6).toFixed(1)} MB`);
}
