// Which chunks of node:24-alpine a cold start of a Node HTTP server reads until it answers: the
// data of the landing page's chunk grid. Every number the page shows about it comes from here.
//   node site/scripts/chunk-map.ts [image dir]       default: dist/node-24-alpine-boot
// Writes site/.docs/data/node-chunks.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import * as untainer from '../../packages/untainer/src/node.ts';

const dir = process.argv[2] ?? 'dist/node-24-alpine-boot';
const manifest = untainer.parseManifest(
  JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')),
);
const layer = manifest.layers[0]!;
const index = JSON.parse(
  readFileSync(join(dir, 'layers', `${layer.digest.slice(7)}.json`), 'utf8'),
) as { chunkSize: number; chunks: (string | null)[] };
const fetched = new Set<string>();
const sizes = new Map<string, number>();
const image = {
  manifest,
  layers: [
    untainer.chunkedLayer({
      layer,
      index,
      source: {
        fetchChunk: async (_l, hash) => {
          fetched.add(hash);
          const bytes = new Uint8Array(
            readFileSync(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`)),
          );
          sizes.set(hash, bytes.length);
          return bytes;
        },
      },
      decoder: {
        /**
         * Decompress with Node's zstd; the hash is checked by the runtime's tests, not here.
         *
         * @param compressed - The chunk.
         * @param _hash - Unused.
         * @param out - Where to write.
         * @returns The output.
         */
        async decode(compressed, _hash, out) {
          const data = zstdDecompressSync(compressed);
          out.set(data);
          return { out, written: data.length, compressed };
        },
      },
      cache: untainer.createChunkCache(),
    }),
  ],
};
const rt = await untainer.createRuntime({ images: [image] });
const app = await rt.run(image, {
  cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"],
  probe: 'http:3000/',
});
await app.ready({ timeout: 120_000 });
await rt.shutdown({ timeout: 1000 });
let totalBytes = 0;
for (const hash of index.chunks) {
  if (hash) totalBytes += readFileSync(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`)).length;
}
const states = index.chunks.map((hash) => (hash === null ? 0 : fetched.has(hash) ? 2 : 1));
const result = {
  image: manifest.source?.ref ?? manifest.name,
  digest: layer.digest,
  chunkSize: index.chunkSize,
  chunks: index.chunks.length,
  stored: states.filter((s) => s > 0).length,
  fetched: fetched.size,
  fetchedBytes: [...sizes.values()].reduce((a, b) => a + b, 0),
  storedBytes: totalBytes,
  // what a cold start downloads for the image: its boot bundle (0 without one), manifest and index
  bootBytes: (layer.boot?.parts ?? []).reduce((n, p) => n + p.size, 0),
  bootParts: layer.boot?.parts.length ?? 0,
  // one character per chunk: 0 only zeros (never stored), 1 stored, 2 read until ready
  map: states.join(''),
};
writeFileSync(
  new URL('../.docs/data/node-chunks.json', import.meta.url),
  `${JSON.stringify(result)}\n`,
);
console.log(JSON.stringify({ ...result, map: `${result.map.length} states` }));
