// The guide "Postgres in the browser", its data on a persistent disk, checked once on Node: a
// runtime with a disk runs postgres:17-alpine with its data directory on a disk volume, writes a
// row, and stops; a second runtime with the same disk finds the row.
//   node spikes/33-guides/postgres-disk.ts
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from '../../packages/untainer/src/build/build.ts';
import { createRuntime, diskVolume, loadImage } from '../../packages/untainer/src/node.ts';

const out = mkdtempSync(join(tmpdir(), 'untainer-guide-pg-'));
const result = await build('postgres:17-alpine', {
  outDir: out,
  bases: [],
  probe: 'tcp:5432',
  profileEnv: { POSTGRES_PASSWORD: 'dev' },
});
const image = await loadImage(result.dir);
const disk = `guide-pg-${process.pid}`;
const psql = (sql: string) => ['psql', '-U', 'postgres', '-tAc', sql];
try {
  for (const round of [1, 2]) {
    const started = Date.now();
    const rt = await createRuntime({ images: [image], disk: { name: disk } });
    const db = await rt.run(image, {
      env: { POSTGRES_PASSWORD: 'dev' },
      volumes: { '/var/lib/postgresql/data': diskVolume('pgdata') },
    });
    await db.ready({ timeout: 180_000 });
    const sql =
      round === 1
        ? "create table notes (t text); insert into notes values ('kept'); select t from notes"
        : 'select t from notes';
    const [file, ...args] = psql(sql);
    const r = await db.exec(file!, args, { user: 'postgres' });
    console.log(
      JSON.stringify({ round, readyMs: Date.now() - started, exitCode: r.exitCode, out: r.stdout.trim(), err: r.stderr.trim().slice(0, 160) || undefined }),
    );
    await rt.shutdown();
  }
} finally {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  rmSync(join(cache, 'untainer', 'disks', `${disk}.ext4`), { force: true });
  rmSync(out, { recursive: true, force: true });
}
