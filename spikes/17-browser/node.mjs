// The Node side of the browser comparison: same runtime, same images, same measurements.
//   node spikes/17-browser/node.mjs <inline|worker> [nodio] [ra=KB]
import { readFile } from 'node:fs/promises';
import { decompress } from 'fzstd';
import * as untainer from '../../packages/untainer/dist/node.mjs';
import { run } from './common.mjs';

const root = new URL('../../', import.meta.url).pathname;
const io = {
  fetchBytes: async (path) => new Uint8Array(await readFile(root + path)),
  decompress: (b) => decompress(b),
  hostMemory: async () => {
    const m = process.memoryUsage();
    return { rssMiB: Math.round(m.rss / 2 ** 20), arrayBuffersMiB: Math.round(m.arrayBuffers / 2 ** 20) };
  },
};
const result = await run(untainer, io, {
  worker: process.argv[2] === 'worker',
  dio: !process.argv.includes('nodio'),
  ra: Number(process.argv.find((a) => a.startsWith('ra='))?.slice(3)) || undefined,
  bases: { postgres: 'dist/postgres-17-alpine', node: 'dist/node-24-alpine' },
});
console.log(JSON.stringify({ host: `node ${process.version}`, ...result }, null, 2));
