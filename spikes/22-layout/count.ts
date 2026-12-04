// What a start of a built image needs, from its boot bundle: the chunks until ready, the bundle's
// bytes and their share of the compressed OCI image.
//   node spikes/22-layout/count.ts dist/node-24-alpine-boot dist/node-24-alpine-laid
import { readFileSync, statSync } from 'node:fs';

/** Compressed OCI sizes, linux/arm64 (docs/findings.md, "OCI image sizes for linux/arm64"). */
const OCI: Record<string, number> = { node: 62_401_389, postgres: 115_182_774 };

for (const dir of process.argv.slice(2)) {
  const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, 'utf8'));
  const layer = manifest.layers.at(-1);
  const index = JSON.parse(readFileSync(`${dir}/layers/${layer.digest.slice(7)}.json`, 'utf8'));
  let chunks = 0;
  for (const part of layer.boot.parts) {
    const bytes = readFileSync(`${dir}/boot/${part.hash}.bin`);
    const header = JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString());
    chunks += header.chunks.length;
  }
  const bundle = layer.boot.parts.reduce((n: number, p: { size: number }) => n + p.size, 0);
  const oci = OCI[manifest.name]!;
  // a cold start fetches the manifest, the layer index and the bundle (and no single chunk)
  const files =
    statSync(`${dir}/manifest.json`).size + statSync(`${dir}/layers/${layer.digest.slice(7)}.json`).size;
  console.log(
    `${dir}: ${chunks} of ${index.chunks.length} chunks until ready, bundle ${bundle} B in ${layer.boot.parts.length} parts, ${((100 * bundle) / oci).toFixed(1)}% of the compressed OCI image (${oci} B); ` +
      `with manifest and index ${bundle + files} B, ${((100 * (bundle + files)) / oci).toFixed(1)}%; manifest ${statSync(`${dir}/manifest.json`).size} B`,
  );
}
