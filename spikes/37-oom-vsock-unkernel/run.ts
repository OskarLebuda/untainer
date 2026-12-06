// Does the guest's vsock stop working after memory runs out on unkernel alone? The scenario of
// spikes/36-oom-worker/ (a VM of 96 MiB; one program sleeps 3 s and kills itself with SIGKILL;
// an awk grows 1 MiB at a time until it is killed) with unkernel's own API and its base shell:
// no layers, loop devices, overlays, cgroups or namespaces. The one piece of untainer is the memory
// guard (`guest/unc-helper.aarch64 guard`, as the runtime starts it: copied to the guest's tmpfs,
// in its own session, its heartbeat written to a host file system over 9p once a second).
//
//   node spikes/37-oom-vsock-unkernel/run.ts [runs] [label]
//   WORKER=0 node spikes/37-oom-vsock-unkernel/run.ts 30 inline
//   GUARD=off node spikes/37-oom-vsock-unkernel/run.ts 30 no-guard
//
// KILL_AT=MS with GUARD=off has the console's shell ask for the kill (sysrq f) MS after the awk
// started, so that nothing of untainer is in the guest.
// PROGRAMS=layer runs the programs from an image layer over a direct-I/O loop device (see
// below); PROGRAMS=layer-mount the same layer through BusyBox's `mount -o loop` (a loop device
// without direct I/O); PROGRAMS=9p the base shell's BusyBox from a host file system over 9p.
// WORKER=0 runs the kernel on the child's own thread (default: a worker). GUARD=<belowKiB>/<forMs>
// (default 8192/1000, the runtime's) sets the guard; GUARD=off starts none, and the heartbeat is
// then written by a loop of the console's shell instead. Each run is a child process, killed after
// 200 s. Per run: `vsockDead`: `echo ok` through exec() gets no answer within 15 s once both
// programs ended (or 40 s passed); `consoleShell`: whether the console's shell (no vsock) answers
// then, and the state of the guard's threads; `maxBeatGap`: the longest the heartbeat file got no
// write, in host ms; `invokers`: who asked for each out-of-memory kill and the order of its
// allocation (-1: sysrq); `red`: the vsock is dead, the heartbeat stopped for 30 s, or the
// self-killing program did not end with SIGKILL.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const CHILD_LIMIT = 200_000;

if (process.argv[2] === '--child') await child();
else await parent();

/**
 * Run the child once per run, write each run's result, and sum up.
 *
 * @returns Nothing.
 */
async function parent(): Promise<void> {
  const runs = Number(process.argv[2] ?? 10);
  const label = process.argv[3] ?? 'run';
  const dir = join(import.meta.dirname, 'results');
  mkdirSync(dir, { recursive: true });
  const platform = `${process.platform}-${process.arch}`;
  const file = join(dir, `${label}-${platform}.jsonl`);
  const sum = { runs, red: 0, vsockDead: 0, guardKills: 0, redWithGuardKill: 0 };
  for (let run = 1; run <= runs; run++) {
    const p = spawn(process.execPath, [import.meta.filename, '--child'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let result: Record<string, unknown> | undefined;
    createInterface({ input: p.stdout! }).on('line', (line) => {
      try {
        const event = JSON.parse(line) as { result?: Record<string, unknown> };
        if (event.result) result = event.result;
      } catch {
        // not ours
      }
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), CHILD_LIMIT);
    await new Promise((resolve) => p.on('exit', resolve));
    clearTimeout(timer);
    const out: Record<string, unknown> = { run, ...(result ?? { blocked: true, red: true }) };
    const guarded = ((out.invokers as string[] | undefined) ?? []).some((i) => i.endsWith('/-1'));
    sum.red += out.red ? 1 : 0;
    sum.vsockDead += out.vsockDead ? 1 : 0;
    sum.guardKills += guarded ? 1 : 0;
    sum.redWithGuardKill += guarded && out.red ? 1 : 0;
    appendFileSync(file, `${JSON.stringify(out)}\n`);
    console.log(JSON.stringify(out));
  }
  const total = {
    label,
    platform,
    worker: process.env.WORKER !== '0',
    guard: process.env.GUARD ?? '8192/1000',
    ...sum,
  };
  appendFileSync(file, `${JSON.stringify({ summary: total })}\n`);
  console.log(JSON.stringify({ summary: total }));
}

/**
 * One run.
 *
 * @returns Nothing; it prints its result and exits.
 */
async function child(): Promise<void> {
  // unkernel as the untainer package has it (spikes/ has no node_modules of its own in Docker)
  const { createKernel, MemoryFs } = (await import(
    import.meta.resolve('unkernel/node', pathToFileURL(join(import.meta.dirname, '../../packages/untainer/package.json')).href)
  )) as typeof import('unkernel/node');
  const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
  const guard = process.env.GUARD ?? '8192/1000';
  const result: Record<string, unknown> = {};
  let lastBeat = Date.now();
  let maxGap = 0;
  const beatFs = {
    getattr: (p: string) => {
      if (p === '/') return { type: 'dir' as const, mode: 0o755, uid: 0, gid: 0, mtimeMs: 0 };
      if (p === '/beat') {
        return { type: 'file' as const, mode: 0o600, size: 0, uid: 0, gid: 0, mtimeMs: 0 };
      }
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    },
    readdir: () => [{ name: 'beat', type: 'file' as const }],
    open: () => ({
      read: () => new Uint8Array(0),
      write: (_offset: number, data: Uint8Array) => {
        const now = Date.now();
        maxGap = Math.max(maxGap, now - lastBeat);
        lastBeat = now;
        return data.length;
      },
    }),
  };
  const helper = new MemoryFs();
  helper.writeFile(
    '/unc-helper',
    readFileSync(join(import.meta.dirname, '../../packages/untainer/guest/unc-helper.aarch64')),
    { mode: 0o755 },
  );
  // PROGRAMS=layer: the programs come from the hello test image's layer, a file served over 9p
  // and mounted through a direct-I/O loop device (as the runtime mounts a layer), run in a chroot
  const programs = process.env.PROGRAMS ?? 'initramfs';
  const layer = programs.startsWith('layer');
  if (layer) {
    const { helloImage } = await import('../../packages/untainer/test/support/images.ts');
    const source = (await helloImage()).layers[0]!;
    helper.writeFile('/layer.erofs', await source.read(0, source.size), { mode: 0o644 });
  }
  /**
   * How to run a BusyBox applet from where PROGRAMS says.
   *
   * @param name - The applet.
   * @returns The command line's start.
   */
  const applet = (name: string) =>
    layer ? `chroot /l /bin/${name}` : programs === '9p' ? `/bb/busybox ${name}` : `/bin/${name}`;
  const kernel = await createKernel({
    memoryMiB: 96,
    worker: process.env.WORKER !== '0',
    log: () => {},
    mounts: { '/u': { fs: helper, readOnly: true }, '/b': { fs: beatFs } },
  });
  result.transport = (kernel as { transport?: string }).transport;
  let t0 = Date.now();
  const lines: { at: number; line: string }[] = [];
  let rest = '';
  const decoder = new TextDecoder();
  kernel.onOutput((bytes: Uint8Array) => {
    rest += decoder.decode(bytes, { stream: true });
    const parts = rest.split('\n');
    rest = parts.pop()!;
    for (const line of parts) lines.push({ at: Date.now() - t0, line: line.trim() });
  });
  /**
   * Wait for a promise, at most `ms`.
   *
   * @param p - The promise.
   * @param ms - Milliseconds.
   * @returns Its value, or 'timeout'.
   */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p.finally(() => clearTimeout(timer)),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(resolve, ms, 'timeout');
      }),
    ]);
  };
  try {
    // as the runtime's `unc init`: kwtty never chosen, the guard copied to tmpfs and started
    // in its own session, or (GUARD=off) a heartbeat from the console's shell
    const setup =
      'echo 4096 > /proc/sys/vm/min_free_kbytes; for p in $(pidof kwtty); do echo -1000 > /proc/$p/oom_score_adj; done; ' +
      'install -m 755 /u/unc-helper /run/unc-helper; ' +
      (programs === 'layer' ? 'mkdir -p /l; /run/unc-helper loop /u/layer.erofs /l > /dev/null; ' : '') +
      (programs === 'layer-mount' ? 'mkdir -p /l; mount -t erofs -o loop,ro /u/layer.erofs /l; ' : '') +
      (guard === 'off'
        ? ''
        : `setsid /run/unc-helper guard --below ${guard.split('/')[0]} --for ${guard.split('/')[1]} --beat /b/beat < /dev/null > /dev/null 2>&1 &`);
    await kernel.exec('/bin/sh', ['-c', setup], { user: 'root' });
    if (programs === '9p') {
      const busybox = await kernel.exec('/bin/cat', ['/bin/busybox'], {
        user: 'root',
        encoding: 'buffer',
      });
      const bb = new MemoryFs();
      bb.writeFile('/busybox', busybox.stdout as Uint8Array, { mode: 0o755 });
      await kernel.mount('/bb', bb, { readOnly: true });
    }
    // BEAT=off (with GUARD=off): no heartbeat at all, so nothing writes over 9p meanwhile;
    // BEAT=tmpfs: the same loop, writing to a file in the guest's tmpfs instead
    if (guard === 'off' && process.env.BEAT !== 'off') {
      const file = process.env.BEAT === 'tmpfs' ? '/run/beat' : '/b/beat';
      kernel.write(`while :; do echo b > ${file}; sleep 1; done &\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    t0 = Date.now();
    lastBeat = Math.max(lastBeat, t0 - 1000);
    maxGap = 0;
    // programs started through kwtty inherit its -1000: each gets what a container's would (1, 2)
    const selfKill = await kernel.spawn('/bin/sh', ['-c', `echo 1 > /proc/self/oom_score_adj; exec ${applet('sh')} -c 'sleep 3; kill -9 $$'`], {
      pty: false,
      user: 'root',
    });
    void selfKill.stdout.cancel();
    void selfKill.stderr.cancel();
    const grow = await kernel.spawn(
      '/bin/sh',
      ['-c', `echo 2 > /proc/self/oom_score_adj; exec ${applet('awk')} '${GROW}'`],
      { pty: false, user: 'root' },
    );
    void grow.stdout.cancel();
    void grow.stderr.cancel();
    result.growStartedAt = Date.now() - t0;
    // KILL_AT=MS (with GUARD=off): the console's shell asks the kernel for a kill (sysrq f, a
    // builtin) MS after the awk started, in place of the guard
    if (process.env.KILL_AT) {
      setTimeout(() => kernel.write('echo f > /proc/sysrq-trigger\n'), Number(process.env.KILL_AT));
    }
    const ends = await within(Promise.all([grow.ended, selfKill.ended]), 40_000);
    result.endedAt = Date.now() - t0;
    result.ends = ends === 'timeout' ? 'timeout' : ends.map((e) => JSON.stringify(e));
    const echo = await within(
      kernel
        .exec('/bin/echo', ['ok'], { user: 'root', signal: AbortSignal.timeout(15_000) })
        .then((r: { stdout: string }) => r.stdout.trim())
        .catch((e: { code?: string }) => `error ${e.code}`),
      20_000,
    );
    result.echo = echo;
    result.vsockDead = echo !== 'ok';
    const mark = `C${Math.random().toString(36).slice(2, 8)}`;
    const from = lines.length;
    kernel.write(
      `echo ${mark}-begin; for p in $(pidof unc-helper) $(pidof kwtty); do for t in /proc/$p/task/*; do echo "$p $(cut -d' ' -f2-3 $t/stat)"; done; done; grep MemAvailable /proc/meminfo; echo ${mark}-end\n`,
    );
    const until = Date.now() + 10_000;
    while (Date.now() < until && !lines.slice(from).some((l) => l.line.startsWith(`${mark}-end`))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const shown = lines.slice(from).map((l) => l.line);
    const begin = shown.findIndex((l) => l.startsWith(`${mark}-begin`));
    const end = shown.findIndex((l) => l.startsWith(`${mark}-end`));
    result.consoleShell = end > begin && begin >= 0 ? shown.slice(begin + 1, end) : 'no answer';
    result.maxBeatGap = Math.max(maxGap, Date.now() - lastBeat);
    result.invokers = lines
      .map((l) => / (\S+) invoked oom-killer:.*order=(-?\d+)/.exec(l.line))
      .filter((m) => m !== null)
      .map((m) => `${m[1]}/${m[2]}`);
    result.killAt = lines.find((l) => /Killed process/.test(l.line))?.at;
    result.loopOrAllocFailures = lines.filter((l) => /allocation failure|error, dev loop/.test(l.line)).length;
    const self = ends === 'timeout' ? undefined : (ends[1] as { exitCode: number | null; signal: number | null });
    result.red =
      result.vsockDead ||
      (result.maxBeatGap as number) >= 30_000 ||
      !(self && (self.signal === 9 || self.exitCode === 137));
  } catch (error) {
    result.red = true;
    result.error = (error as Error).message.slice(0, 200);
  }
  process.stdout.write(`${JSON.stringify({ result })}\n`);
  await within(kernel.stop().catch(() => {}), 5000);
  process.exit(0);
}
