// Build node:24-alpine or postgres:17-alpine with a boot bundle, laid out by its start or not:
//   node spikes/22-layout/build.ts node laid|flat     -> dist/node-24-alpine-laid | -boot
//   node spikes/22-layout/build.ts postgres laid|flat -> dist/postgres-17-alpine-laid | -boot
// node starts a Node HTTP server on 3000 (as site/scripts/chunk-map.ts does), postgres its own
// command with POSTGRES_PASSWORD=dev. Prints the step times and the layer, as JSON.
import { build } from '../../packages/untainer/src/build/build.ts';

const [which = 'node', mode = 'laid'] = process.argv.slice(2);
const node = which === 'node';
const ref = node ? 'node:24-alpine' : 'postgres:17-alpine';
const outDir = `dist/${ref.replace(':', '-')}-${mode === 'laid' ? 'laid' : 'boot'}`;
const result = await build(ref, {
  outDir,
  probe: node ? 'http:3000/' : 'tcp:5432',
  layout: mode === 'laid',
  bases: [],
  ...(node
    ? { profileCmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"] }
    : { profileEnv: { POSTGRES_PASSWORD: 'dev' } }),
  onProgress: (e) => {
    if (e.state === 'done') console.log(`${e.step} ${e.ms} ms`);
  },
});
const layer = result.manifest.layers[0]!;
console.log(JSON.stringify({ outDir, digest: layer.digest, size: layer.size, sizes: result.sizes }));
