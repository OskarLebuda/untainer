// What a host stores for an image now, and what it would store if the chunks of the boot bundle
// existed only in the bundle's parts (the layer index pointing a chunk at its part and offset):
// bytes and files, before and after, per image directory.
//   node spikes/22-layout/dedup.ts dist/node-24-alpine-laid dist/postgres-17-alpine-laid
import { readFileSync, statSync } from 'node:fs';

for (const dir of process.argv.slice(2)) {
  const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
  let chunkBytes = 0;
  let chunkFiles = 0;
  let bundledBytes = 0;
  let bundledFiles = 0;
  let partBytes = 0;
  let parts = 0;
  for (const layer of manifest.layers) {
    const index = JSON.parse(readFileSync(`${dir}/layers/${layer.digest.slice(7)}.json`, 'utf8'));
    const bundled = new Set<string>();
    for (const part of layer.boot?.parts ?? []) {
      const bytes = readFileSync(`${dir}/boot/${part.hash}.bin`);
      const header = JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString());
      for (const [hash] of header.chunks) bundled.add(hash);
      partBytes += part.size;
      parts++;
    }
    for (const hash of new Set(index.chunks.filter(Boolean) as string[])) {
      const size = statSync(`${dir}/chunks/${hash.slice(0, 2)}/${hash}.zst`).size;
      chunkBytes += size;
      chunkFiles++;
      if (bundled.has(hash)) {
        bundledBytes += size;
        bundledFiles++;
      }
    }
  }
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  const before = chunkBytes + partBytes;
  const after = chunkBytes - bundledBytes + partBytes;
  console.log(
    `${dir}: now ${mb(before)} in ${chunkFiles + parts} files (chunks ${mb(chunkBytes)}, boot ${mb(partBytes)}); ` +
      `chunks only in the bundle: ${mb(after)} in ${chunkFiles - bundledFiles + parts} files, ` +
      `${mb(bundledBytes)} (${((100 * bundledBytes) / before).toFixed(1)}%) less`,
  );
}
