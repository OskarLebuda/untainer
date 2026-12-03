// Compress every chunk of the postgres image at zstd level 3 (as packed) and 19, one after
// another as packLayer does, timing only the compression; also level 19 on 4 worker threads.
// Needs spikes/out/postgres-17-alpine.erofs (spikes/18-memory/make-ext4.mjs writes it).
//   node spikes/22-zstd-level.mjs
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';

const file = new URL('./out/postgres-17-alpine.erofs', import.meta.url).pathname;
const bytes = readFileSync(file);
const CHUNK = 256 * 1024;
const chunks = [];
for (let o = 0; o < bytes.length; o += CHUNK) {
  const c = bytes.subarray(o, o + CHUNK);
  if (!c.every((b) => b === 0)) chunks.push(c);
}
const level = (l) => ({ params: { [zlib.constants.ZSTD_c_compressionLevel]: l } });
const result = { chunks: chunks.length, rawMB: +(chunks.length * CHUNK / 1e6).toFixed(1), cpus: availableParallelism() };
for (const l of [3, 19]) {
  const t = performance.now();
  let out = 0;
  for (const c of chunks) out += zlib.zstdCompressSync(c, level(l)).length;
  result[`level${l}`] = { ms: Math.round(performance.now() - t), MB: +(out / 1e6).toFixed(1) };
}
// level 19 on 4 threads: the chunks split in 4
const t = performance.now();
const parts = [0, 1, 2, 3].map((k) => chunks.filter((_, i) => i % 4 === k));
await Promise.all(
  parts.map(
    (part) =>
      new Promise((ok, fail) => {
        const w = new Worker(
          `const { parentPort, workerData } = require('node:worker_threads'); const zlib = require('node:zlib');
           let n = 0; for (const c of workerData) n += zlib.zstdCompressSync(c, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } }).length;
           parentPort.postMessage(n);`,
          { eval: true, workerData: part },
        );
        w.on('message', ok);
        w.on('error', fail);
      }),
  ),
);
result.level19FourThreads = { ms: Math.round(performance.now() - t) };
console.log(JSON.stringify(result));
