// The same two tasks with container2wasm and with untainer, on one Linux arm64 host (Docker on
// macOS, not CI), from local files (no network during the runs):
//   node    node:24-alpine: `node -e "console.log(process.version)"`, until the process exits
//   postgres postgres:17-alpine: the image's own start (initdb, then the server), until the server
//           says "database system is ready to accept connections" after initdb
// c2w runs the .wasm files convert.sh wrote, with wasmtime; untainer builds the images itself and
// runs them with its CLI. Prints one JSON line per run and the sizes.
//   sh tools/linux-in-docker.sh 'node spikes/32-c2w/measure.ts [runs]'   (reads /out/c2w/*.wasm)
// C2W_ARCH=riscv64 (or aarch64) runs the .wasm files convert-variants.sh wrote for that target
// architecture instead (`<image>-<arch>.wasm`), and C2W_ONLY=1 skips untainer's builds and runs.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const runs = Number(process.argv[2] ?? 3);
const WASMTIME = 'v27.0.0';
const cache = join(process.env.HOME ?? '/root', '.cache', 'wasmtime', WASMTIME);
const wasmtime = join(cache, `wasmtime-${WASMTIME}-aarch64-linux`, 'wasmtime');
if (!existsSync(wasmtime)) {
  execFileSync('sh', [
    '-c',
    `mkdir -p ${cache} && curl -fsSL https://github.com/bytecodealliance/wasmtime/releases/download/${WASMTIME}/wasmtime-${WASMTIME}-aarch64-linux.tar.xz | tar -xJ -C ${cache}`,
  ]);
}
const cli = join(import.meta.dirname, '../../packages/untainer/src/cli/index.ts');
const c2w = '/out/c2w';
const built = '/tmp/untainer-images';

/**
 * Bytes of the files under a directory.
 *
 * @param dir - The directory.
 * @returns Their sum.
 */
function du(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) n += statSync(join(e.parentPath, e.name)).size;
  }
  return n;
}

/**
 * Run a command until it exits, or until its output matches `until`, and time it.
 *
 * @param argv - The command.
 * @param until - What in its output (stdout and stderr) ends the run; undefined: its exit.
 * @param limit - Milliseconds before it is killed.
 * @returns Milliseconds, how it ended, and the output's last line.
 */
function timed(
  argv: string[],
  until: RegExp | undefined,
  limit: number,
): Promise<{ ms: number; ended: string; last: string }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    let done = false;
    /**
     * Settle once.
     *
     * @param ended - How it ended.
     * @returns Nothing.
     */
    const finish = (ended: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      p.kill('SIGKILL');
      const lines = text.trim().split('\n');
      resolve({ ms: Date.now() - started, ended, last: (lines.at(-1) ?? '').slice(0, 120) });
    };
    for (const stream of [p.stdout, p.stderr]) {
      stream.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        if (until?.test(text)) finish('matched');
      });
    }
    p.on('exit', (code) => finish(`exit ${code}`));
    const timer = setTimeout(() => finish('timeout'), limit);
  });
}

// after initdb's own temporary server: the image's entrypoint says init is complete, then the
// real server starts
const PG_READY = /init process complete[\s\S]*ready to accept connections/;
const tasks = [
  {
    name: 'node',
    image: 'node:24-alpine',
    cmd: ['node', '-e', 'console.log(process.version)'],
    until: undefined,
    build: [] as string[],
  },
  // built as the documentation says to build a server: with its probe, so laid out by its start
  {
    name: 'postgres',
    image: 'postgres:17-alpine',
    cmd: [] as string[],
    until: PG_READY,
    build: ['--probe', 'tcp:5432', '-e', 'POSTGRES_PASSWORD=dev'],
  },
];

const arch = process.env.C2W_ARCH;
const only = process.env.C2W_ONLY === '1';
const tool = arch ? `c2w-${arch}` : 'c2w';
for (const task of tasks) {
  const file = `${task.image.replace(/[:/]/g, '-')}`;
  const wasm = join(c2w, `${file}${arch ? `-${arch}` : ''}.wasm`);
  const dir = join(built, file);
  if (!only) {
    const start = Date.now();
    execFileSync(process.execPath, [cli, 'build', task.image, '-o', dir, ...task.build], {
      stdio: 'ignore',
    });
    console.log(
      JSON.stringify({
        tool: 'untainer',
        task: task.name,
        buildMs: Date.now() - start,
        imageBytes: du(dir),
      }),
    );
  }
  if (existsSync(wasm)) {
    console.log(JSON.stringify({ tool, task: task.name, wasmBytes: statSync(wasm).size }));
  }
  for (let run = 1; run <= runs; run++) {
    if (existsSync(wasm)) {
      // c2w passes the command to the container; postgres' start needs its trust setting
      // the image's own option, before the command: without it, a closed stdin ends it at once
      // with exit code 1 and no message
      const argv =
        task.name === 'postgres'
          ? [
              wasmtime,
              wasm,
              '--no-stdin',
              'sh',
              '-c',
              'POSTGRES_HOST_AUTH_METHOD=trust exec docker-entrypoint.sh postgres',
            ]
          : [wasmtime, wasm, '--no-stdin', ...task.cmd];
      console.log(JSON.stringify({ tool, task: task.name, run, ...(await timed(argv, task.until, 1_800_000)) }));
    }
    if (only) continue;
    const argv = [
      process.execPath,
      cli,
      'run',
      dir,
      ...(task.name === 'postgres' ? ['-e', 'POSTGRES_HOST_AUTH_METHOD=trust'] : ['--', ...task.cmd]),
    ];
    console.log(JSON.stringify({ tool: 'untainer', task: task.name, run, ...(await timed(argv, task.until, 600_000)) }));
  }
}
