// Record which chunks a start of Postgres and Node reads (the same start as spikes/17-browser),
// and write those chunks again in every candidate format, from their uncompressed content:
// zstd as packed (level 3) and at level 19, gzip, deflate and deflate-raw at level 9, and
// Brotli at quality 11. Output: spikes/out/decoders/<format>/<hash> and touched.json.
//   node spikes/19-decoders/prepare.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
import * as untainer from '../../packages/untainer/dist/node.mjs';
import { loadImage, startBoth } from '../17-browser/common.mjs';

const root = new URL('../../', import.meta.url).pathname;
const io = {
  fetchBytes: async (path) => new Uint8Array(readFileSync(root + path)),
  decompress: (b) => new Uint8Array(zlib.zstdDecompressSync(b)),
};
const bases = { postgres: 'dist/postgres-17-alpine', node: 'dist/node-24-alpine' };
const rt = await untainer.createRuntime({ memoryMiB: 1024 });
const images = { postgres: await loadImage(untainer, bases.postgres, io), node: await loadImage(untainer, bases.node, io) };
await startBoth(rt, images);
await rt.shutdown({ timeout: 1000 });

const out = `${root}spikes/out/decoders/`;
const formats = {
  zstd: (raw, z) => z,
  zstd19: (raw) => zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } }),
  gzip: (raw) => zlib.gzipSync(raw, { level: 9 }),
  deflate: (raw) => zlib.deflateSync(raw, { level: 9 }),
  'deflate-raw': (raw) => zlib.deflateRawSync(raw, { level: 9 }),
  br: (raw) => zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
};
for (const f of Object.keys(formats)) mkdirSync(out + f, { recursive: true });
const touched = [];
const sizes = Object.fromEntries(Object.keys(formats).map((f) => [f, 0]));
let raw = 0;
for (const [name, { stats }] of Object.entries(images)) {
  for (const hash of stats.chunks) {
    const z = readFileSync(`${root}${bases[name]}/chunks/${hash.slice(0, 2)}/${hash}.zst`);
    const data = zlib.zstdDecompressSync(z);
    raw += data.length;
    for (const [f, make] of Object.entries(formats)) {
      const bytes = make(data, z);
      sizes[f] += bytes.length;
      writeFileSync(`${out}${f}/${hash}`, bytes);
    }
    touched.push({ image: name, hash, size: data.length });
  }
}
writeFileSync(`${out}touched.json`, JSON.stringify(touched));
console.log(JSON.stringify({ chunks: touched.length, rawMB: +(raw / 1e6).toFixed(1), MB: Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, +(v / 1e6).toFixed(1)])) }));
