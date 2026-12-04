// Build an image N times and print, per build, the memory it records and the peak of every start
// it made (from profile.json): how much the recorded memory varies from build to build.
//   node spikes/25-memory/repeat-build.ts node 10
//   node spikes/25-memory/repeat-build.ts postgres 10
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from '../../packages/untainer/src/build/build.ts';

const [which = 'node', n = '10'] = process.argv.slice(2);
const node = which === 'node';
const work = mkdtempSync(join(tmpdir(), 'untainer-memory-'));
for (let i = 1; i <= Number(n); i++) {
  try {
    const result = await build(node ? 'node:24-alpine' : 'postgres:17-alpine', {
      outDir: join(work, `${which}-${i}`),
      bases: [],
      probe: node ? 'http:3000/' : 'tcp:5432',
      ...(node
        ? { profileCmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"] }
        : { profileEnv: { POSTGRES_PASSWORD: 'dev' } }),
    });
    const profile = JSON.parse(readFileSync(join(result.dir, 'profile.json'), 'utf8'));
    console.log(
      JSON.stringify({ build: i, memoryMiB: result.manifest.profile?.memoryMiB, peaks: profile.peaks, digest: result.manifest.layers.at(-1)!.digest.slice(7, 19) }),
    );
  } catch (error) {
    console.log(JSON.stringify({ build: i, error: (error as Error).message }));
  }
}
