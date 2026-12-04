// Whether two image directories hold the same tree in their (first) layer: every path, type,
// mode, owner, mtime, link count, size, link target, device, xattr and content, read from the
// erofs images with the build's own reader. For a laid-out image against a flat build of the same
// OCI image.
//   node spikes/22-layout/compare.ts <flat image dir> <laid-out image dir>
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readErofs } from '../../packages/untainer/src/build/erofs.ts';
import { unpackLayer } from '../../packages/untainer/src/build/pack.ts';
import type { ErofsEntry, ErofsImage } from '../../packages/untainer/src/types/erofs.ts';

/**
 * Read an image directory's first layer.
 *
 * @param dir - The image directory.
 * @returns Its erofs image.
 */
async function layerOf(dir: string): Promise<ErofsImage> {
  const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
  return readErofs(await unpackLayer(dir, manifest.layers[0]));
}

/**
 * What a path is, without where its data lies.
 *
 * @param image - Its image.
 * @param e - The entry.
 * @returns A string to compare.
 */
function describe(image: ErofsImage, e: ErofsEntry): string {
  return JSON.stringify([
    e.type, e.mode, e.uid, e.gid, e.mtime, e.nlink, e.size, e.linkname ?? null,
    e.devmajor ?? null, e.devminor ?? null,
    Object.entries(e.xattrs).map(([k, v]) => [k, Buffer.from(v).toString('hex')]),
    e.type === 'file' ? createHash('sha256').update(image.data(e)).digest('hex') : null,
  ]);
}

const [a, b] = await Promise.all(process.argv.slice(2, 4).map((d) => layerOf(d!)));
const left = new Map(a!.entries.map((e) => [e.path, describe(a!, e)]));
const right = new Map(b!.entries.map((e) => [e.path, describe(b!, e)]));
let differences = 0;
for (const [path, d] of left) {
  if (right.get(path) !== d) {
    differences++;
    if (differences <= 5) console.log(`differs: /${path}`);
  }
}
for (const path of right.keys()) if (!left.has(path)) differences++;
console.log(`${left.size} and ${right.size} entries, ${differences} differences`);
