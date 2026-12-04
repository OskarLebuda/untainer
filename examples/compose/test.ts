// Start the example with `untainer up`, add a note over HTTP, start it again, and read the note
// back: the API answers from Postgres, and Postgres' data outlives the containers in its named
// volume. The test's project has a volume of its own, removed at the end.
//
//   pnpm build (at the repository root) && pnpm --filter example-compose test
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const cli = new URL('../../packages/untainer/dist/cli.mjs', import.meta.url).pathname;
const project = `notes-test-${process.pid}`;
const volumes = join(
  process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
  'untainer',
  'volumes',
  project,
);

/**
 * Run `untainer up` for the example until its services are ready.
 *
 * @returns A function that stops them (Ctrl-C) and resolves with the exit code.
 * @throws {Error} When `up` exits first.
 */
async function up(): Promise<() => Promise<number | null>> {
  const started = performance.now();
  const child = spawn(process.execPath, [cli, 'up', '-p', project], {
    cwd: new URL('.', import.meta.url).pathname,
    stdio: ['ignore', 'inherit', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr += d;
    process.stderr.write(d);
  });
  await Promise.race([
    new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (stderr.includes('are ready')) resolve(clearInterval(timer));
      }, 100);
    }),
    exited.then((code) => {
      throw new Error(`untainer up exited with ${code} before its services were ready`);
    }),
  ]);
  console.log(`--- up and ready in ${Math.round(performance.now() - started)} ms`);
  return () => {
    child.kill('SIGINT');
    return exited;
  };
}

/**
 * Ask the API until it answers: it has no probe, so it is ready before it listens.
 *
 * @param path - The path.
 * @param init - The request.
 * @returns The answer.
 * @throws {Error} When it does not answer within 30 s.
 */
async function api(path: string, init?: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      return await fetch(`http://127.0.0.1:3000${path}`, init);
    } catch (error) {
      if (i > 150) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/**
 * Fail the test.
 *
 * @param message - Why.
 * @returns Never.
 * @throws {Error} Always.
 */
function fail(message: string): never {
  throw new Error(message);
}

const text = `kept across restarts ${Date.now()}`;
try {
  let stop = await up();
  try {
    const first = (await (await api('/')).json()) as {
      postgres: string;
      notes: { body: string }[];
    };
    console.log(`--- GET / ->`, first);
    if (!first.postgres.startsWith('PostgreSQL 17')) fail(`not postgres 17: ${first.postgres}`);
    if (first.notes[0]?.body !== 'hello from postgres') fail('no first note');
    const added = await api('/notes', { method: 'POST', body: text });
    if (added.status !== 201) fail(`POST /notes: ${added.status} ${await added.text()}`);
  } finally {
    console.log(`--- stopped: exit code ${await stop()}`);
  }
  stop = await up();
  try {
    const again = (await (await api('/')).json()) as { notes: { body: string }[] };
    console.log(`--- GET / after a new up ->`, again);
    if (!again.notes.some((n) => n.body === text)) fail('the note did not outlive the containers');
  } finally {
    console.log(`--- stopped: exit code ${await stop()}`);
  }
  console.log('ok: the API answered from postgres, and the data outlived the containers');
} finally {
  rmSync(volumes, { recursive: true, force: true });
}
