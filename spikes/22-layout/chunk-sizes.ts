// How mkfs.erofs --chunksize=4096 cut the files of a laid-out image into chunks: files by chunk
// size in blocks.
//   node spikes/22-layout/chunk-sizes.ts dist/node-24-alpine-laid
import { readFileSync } from 'node:fs';
import { readErofs } from '../../packages/untainer/src/build/erofs.ts';
import { unpackLayer } from '../../packages/untainer/src/build/pack.ts';

const dir = process.argv[2] ?? 'dist/node-24-alpine-laid';
const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
const image = readErofs(await unpackLayer(dir, manifest.layers.at(-1)));
const bySize = new Map<number, number>();
let inline = 0;
for (const e of image.entries) {
  if (e.type !== 'file') continue;
  if (e.chunks) bySize.set(e.chunks.blocks, (bySize.get(e.chunks.blocks) ?? 0) + 1);
  else inline++;
}
console.log(`files by chunk size in blocks: ${JSON.stringify(Object.fromEntries([...bySize].sort((a, b) => a[0] - b[0])))}; without chunks: ${inline}`);
