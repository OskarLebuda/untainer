// Does the memory guard kill anything in a healthy run? postgres:17-alpine built with a profile
// under load (`--profile-script` with queries), started with the memory that build recorded, and
// given the same queries N times. Prints what the build recorded and, per round, how the queries
// ended and what the console says about memory: lines of the guard (`unc-guard:`) and of the
// kernel's own out-of-memory killer.
//   node spikes/30-guard-healthy/postgres-load.ts [rounds]
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from '../../packages/untainer/src/build/build.ts';
import { createRuntime, loadImage } from '../../packages/untainer/src/node.ts';

const rounds = Number(process.argv[2] ?? 3);
const QUERIES =
  "psql -v ON_ERROR_STOP=1 -U postgres -c 'create table t as select g, md5(g::text) as h from generate_series(1, 200000) g' " +
  "-c 'create index on t (h)' -c 'select count(*) from t where g % 7 = 0' -c 'select h from t order by h limit 5'";
const out = mkdtempSync(join(tmpdir(), 'untainer-guard-healthy-'));
const result = await build('postgres:17-alpine', {
  bases: [],
  outDir: out,
  probe: 'tcp:5432',
  profileEnv: { POSTGRES_PASSWORD: 'dev' },
  profileScript: QUERIES,
});
const image = await loadImage(result.dir);
console.log(JSON.stringify({ memoryMiB: result.manifest.profile?.memoryMiB }));

const rt = await createRuntime({ images: [image] });
let consoleText = '';
const reader = rt.vm.output.getReader();
const decoder = new TextDecoder();
void (async () => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    consoleText += decoder.decode(value, { stream: true });
  }
})().catch(() => {});
const db = await rt.run(image, { name: 'db', env: { POSTGRES_PASSWORD: 'dev' } });
await db.ready({ timeout: 120_000 });
for (let round = 1; round <= rounds; round++) {
  const started = Date.now();
  // each round drops its table again: the container's writable layer is a tmpfs in the guest's memory
  const script =
    QUERIES.replace('create table t as', `create table t${round} as`)
      .replace('create index on t ', `create index on t${round} `)
      .replaceAll(' from t ', ` from t${round} `) + ` -c 'drop table t${round}' -c 'checkpoint'`;
  const r = await db.exec('/bin/sh', ['-c', script], { user: 'postgres' });
  const mem = await rt.vm.exec('/bin/sh', ['-c', 'grep MemAvailable /proc/meminfo'], { user: 'root' });
  console.log(
    JSON.stringify({
      round,
      exitCode: r.exitCode,
      ms: Date.now() - started,
      memAvailable: mem.stdout.trim(),
      stderr: r.stderr.trim().slice(0, 200) || undefined,
    }),
  );
}
console.log(
  JSON.stringify({
    vmMemoryMiB: rt.vm.memoryMiB,
    guardLines: (consoleText.match(/unc-guard:/g) ?? []).length,
    kernelOomLines: (consoleText.match(/invoked oom-killer/g) ?? []).length,
    dbState: db.state,
  }),
);
await rt.shutdown();
