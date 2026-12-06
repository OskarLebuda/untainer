// Why does the guest stop sending its heartbeat after it runs out of memory, now and then, when
// the VM runs in a worker? The scenario of test/memory.vm.test.ts ("a container killed by SIGKILL
// is not out of memory because another container was"), N times: a VM of 96 MiB; one container
// sleeps 3 s and kills itself with SIGKILL; another one's awk grows 1 MiB at a time until the
// memory guard (or the kernel) has it killed.
//
//   node spikes/36-oom-worker/run.ts [runs] [label]
//   UNTAINER_WORKER=0 node spikes/36-oom-worker/run.ts 60 inline
//   GUARD=16384/250 node spikes/36-oom-worker/run.ts 60 guard-16384-250
//
// UNTAINER_WORKER=0 runs the VM on the child's own thread (the runtime's default is a worker);
// GUARD=<belowKiB>/<forMs> sets the runtime's memory guard, GUARD=off turns it off. Each run is a
// child process (`--child`), killed after 200 s; it sends its events as JSON lines as they come.
//
// The child sees the heartbeat itself: a module hook adds a call to the line of vm.ts that records
// each write of the beat file, and raises the runtime's 30 s limit (BEAT_TIMEOUT, 120 s here), so
// that the run goes on past where the test fails and the guest can be looked at. A run is `red`
// when the test would fail: the heartbeat stopped for 30 s or more, the awk did not end out of
// memory, or the other container did not end with SIGKILL and without `oomKilled`. Once the
// heartbeat has been silent for 5 s, and again at the end, the child asks the guest through
// unkernel's own exec() (not untainer's, which a dead runtime refuses), with a 15 s limit:
// `echo ok`, then the state of every thread of unc-helper guard (State, wchan, the beat
// thread's stack when the kernel has one), what runs, and MemAvailable.
//
// Per run, besides: times in host milliseconds since the awk's container started: the guard's
// line (`markAt`, with the time it says memory had been short, `markFor`), the first kill line
// (`killAt`), the kernel's own out-of-memory events (`kernelOoms`); `loopErrors`: console lines
// about failed reads of a layer's loop device (`I/O error, dev loop`, `resource error, dev
// loop`); `sigbus`: exit statuses or lines that say SIGBUS (signal 7).
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const CHILD_LIMIT = 200_000;
const BEAT_LIMIT = 30_000;
const LOOP_ERROR = /(I\/O|resource) error, dev loop/;

if (process.argv[2] === '--child') await child();
else await parent();

/**
 * Run the child once per run, write each run's result and console, and sum up.
 *
 * @returns Nothing.
 */
async function parent(): Promise<void> {
  const runs = Number(process.argv[2] ?? 10);
  const label = process.argv[3] ?? 'run';
  const dir = join(import.meta.dirname, 'results');
  mkdirSync(join(dir, 'console'), { recursive: true });
  const platform = `${process.platform}-${process.arch}`;
  const file = join(dir, `${label}-${platform}.jsonl`);
  const sum = { runs, red: 0, redWithLoopErrors: 0, greenWithLoopErrors: 0, deadGuest: 0 };
  for (let run = 1; run <= runs; run++) {
    const started = Date.now();
    const p = spawn(process.execPath, [import.meta.filename, '--child'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const consoleLines: string[] = [];
    let result: Record<string, unknown> | undefined;
    const diags: unknown[] = [];
    createInterface({ input: p.stdout! }).on('line', (line) => {
      try {
        const event = JSON.parse(line) as {
          console?: string;
          at?: number;
          result?: Record<string, unknown>;
          diag?: unknown;
        };
        if (event.console !== undefined) consoleLines.push(`${event.at} ${event.console}`);
        if (event.diag) diags.push(event.diag);
        if (event.result) result = event.result;
      } catch {
        // not ours
      }
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), CHILD_LIMIT);
    await new Promise((resolve) => p.on('exit', resolve));
    clearTimeout(timer);
    const out: Record<string, unknown> = { run, ...(result ?? { blocked: true, red: true }) };
    out.diags = diags;
    out.ms = Date.now() - started;
    const loop = consoleLines.filter((l) => LOOP_ERROR.test(l)).length;
    out.loopErrors = loop;
    if (out.red) {
      sum.red++;
      if (loop) sum.redWithLoopErrors++;
    } else if (loop) sum.greenWithLoopErrors++;
    if (out.guestAnswered === false) sum.deadGuest++;
    if (out.red || loop) {
      appendFileSync(
        join(dir, 'console', `${label}-${platform}-${run}.log`),
        `${consoleLines.join('\n')}\n`,
      );
    }
    appendFileSync(file, `${JSON.stringify(out)}\n`);
    console.log(JSON.stringify(out));
  }
  const total = {
    label,
    platform,
    worker: process.env.UNTAINER_WORKER !== '0',
    guard: process.env.GUARD ?? 'default',
    ...sum,
  };
  appendFileSync(file, `${JSON.stringify({ summary: total })}\n`);
  console.log(JSON.stringify({ summary: total }));
}

/**
 * One run.
 *
 * @returns Nothing; it prints its events and exits.
 */
async function child(): Promise<void> {
  const beatHook = 'beat.at = Date.now();';
  const limitLine = 'const BEAT_TIMEOUT = 30_000;';
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.endsWith('/src/runtime/vm.ts')) return loaded;
      const source = String(loaded.source);
      if (!source.includes(beatHook) || !source.includes(limitLine)) {
        throw new Error('vm.ts changed: the hook no longer finds its lines');
      }
      return {
        ...loaded,
        source: source
          .replace(beatHook, `${beatHook} globalThis.__onBeat?.();`)
          .replace(limitLine, 'const BEAT_TIMEOUT = 120_000;'),
      };
    },
  });
  const { createRuntime } = await import('../../packages/untainer/src/node.ts');
  const { helloImage } = await import('../../packages/untainer/test/support/images.ts');
  const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
  const emit = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const image = await helloImage();
  const { memoryMiB: _, ...profile } = image.manifest.profile ?? {};
  const unmeasured = { ...image, manifest: { ...image.manifest, profile } };
  const guard = process.env.GUARD;
  const result: Record<string, unknown> = {};

  // the heartbeat as the runtime gets it, and the longest silence
  let t0 = Date.now();
  let lastBeat = Date.now();
  let maxGap = 0;
  let gapAt: number | undefined;
  (globalThis as { __onBeat?: () => void }).__onBeat = () => {
    const now = Date.now();
    if (now - lastBeat > maxGap) {
      maxGap = now - lastBeat;
      gapAt = lastBeat - t0;
    }
    lastBeat = now;
  };
  const gap = () => Math.max(maxGap, Date.now() - lastBeat);

  const rt = await createRuntime({
    images: [unmeasured],
    memoryMiB: 96,
    ...(guard === 'off'
      ? { memoryGuard: false as const }
      : guard
        ? {
            memoryGuard: {
              belowKiB: Number(guard.split('/')[0]),
              forMs: Number(guard.split('/')[1]),
            },
          }
        : {}),
  });
  result.worker = rt.worker;
  result.transport = (rt.vm as { transport?: string }).transport;
  const lines: { at: number; line: string }[] = [];
  let rest = '';
  const reader = rt.vm.output.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
      const parts = rest.split('\n');
      rest = parts.pop()!;
      for (const line of parts) {
        const at = Date.now() - t0;
        lines.push({ at, line: line.trim() });
        emit({ console: line.trim(), at });
      }
    }
  })().catch(() => {});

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

  /**
   * Ask the guest, through unkernel alone, whether it answers, and how the guard's threads are.
   *
   * @param when - A name for the moment, in the event.
   * @returns Whether `echo ok` came back.
   */
  const diagnose = async (when: string): Promise<boolean> => {
    const at = Date.now() - t0;
    const script =
      'for p in $(pidof unc-helper); do ' +
      'for t in /proc/$p/task/*; do ' +
      'echo "task ${t##*/} $(grep State $t/status | tr -s "\\t " " ") wchan=$(cat $t/wchan 2>/dev/null)"; ' +
      'cat $t/stack 2>/dev/null | head -8; done; done; ' +
      'ps -o pid,stat,comm 2>/dev/null | grep -v " ps$" | head -30; ' +
      'grep -E "MemAvailable|MemFree" /proc/meminfo';
    const echo = await within(
      rt.vm
        .exec('/bin/echo', ['ok'], { user: 'root', signal: AbortSignal.timeout(15_000) })
        .then((r) => r.stdout.trim())
        .catch((e: { code?: string }) => `error ${e.code}`),
      20_000,
    );
    const state = await within(
      rt.vm
        .exec('/bin/sh', ['-c', script], { user: 'root', signal: AbortSignal.timeout(15_000) })
        .then((r) => r.stdout.trim().split('\n'))
        .catch((e: { code?: string }) => `error ${e.code}`),
      20_000,
    );
    // the console's shell needs no vsock: whether it answers tells a stopped kernel from a guest
    // whose vsock no longer works
    const mark = `C${Math.random().toString(36).slice(2, 8)}`;
    const from = lines.length;
    rt.vm.write(
      `echo ${mark}-begin; for p in $(pidof unc-helper) $(pidof kwtty); do for t in /proc/$p/task/*; do echo "$p $(cut -d' ' -f2-3 $t/stat)"; done; done; grep MemAvailable /proc/meminfo; echo ${mark}-end\n`,
    );
    const until = Date.now() + 10_000;
    while (Date.now() < until && !lines.slice(from).some((l) => l.line.startsWith(`${mark}-end`))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const shown = lines.slice(from).map((l) => l.line);
    const begin = shown.findIndex((l) => l.startsWith(`${mark}-begin`));
    const end = shown.findIndex((l) => l.startsWith(`${mark}-end`));
    const consoleShell = end > begin && begin >= 0 ? shown.slice(begin + 1, end) : 'no answer';
    emit({ diag: { when, at, beatGap: Date.now() - lastBeat, echo, state, consoleShell } });
    return echo === 'ok';
  };

  try {
    t0 = Date.now();
    const selfKill = await rt.run('hello', {
      name: 'self-kill',
      cmd: ['/bin/sh', '-c', 'sleep 3; kill -9 $$'],
    });
    const hog = await rt.run('hello', { name: 'hog', cmd: ['/bin/awk', GROW] });
    result.hogStartedAt = Date.now() - t0;
    // look at the guest once its heartbeat has been silent for 5 s
    let looked: Promise<boolean> | undefined;
    const watch = setInterval(() => {
      if (!looked && Date.now() - lastBeat > 5000) looked = diagnose('silent 5 s');
    }, 250);
    const hogEnd = await within(hog.wait(), 120_000);
    result.hogEndAt = Date.now() - t0;
    result.hog = hogEnd;
    const selfEnd = await within(
      selfKill.wait().catch((e: { code?: string; message?: string }) => ({
        error: e.code,
        message: e.message?.slice(0, 160),
      })),
      120_000,
    );
    result.selfKillEndAt = Date.now() - t0;
    result.selfKill = selfEnd;
    // a beat may still be due: wait for the next one, as long as the runtime would
    while (Date.now() - lastBeat < BEAT_LIMIT && Date.now() - lastBeat > 1500) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    clearInterval(watch);
    if (looked) result.answeredWhileSilent = await looked;
    result.guestAnswered = await diagnose('end');
    result.maxBeatGap = gap();
    result.beatGapAt = gapAt;
    const at = (re: RegExp) => lines.find((l) => re.test(l.line));
    const mark = at(/unc-guard: .*asking the kernel to kill/);
    result.markAt = mark?.at;
    result.markFor = mark ? Number(/for (\d+) ms/.exec(mark.line)?.[1]) : undefined;
    result.killAt = at(/Killed process/)?.at;
    result.kernelOoms = lines.filter((l) => /invoked oom-killer:.*order=\d/.test(l.line)).length;
    result.firstLoopErrorAt = at(LOOP_ERROR)?.at;
    // who asked for each out-of-memory kill, with the order of its allocation (-1: sysrq), and
    // the tasks of the first kill's list besides the containers' and the guest's own servers
    result.invokers = lines
      .map((l) => / (\S+) invoked oom-killer:.*order=(-?\d+)/.exec(l.line))
      .filter((m) => m !== null)
      .map((m) => `${m[1]}/${m[2]}`);
    const first = lines.findIndex((l) => /Tasks state/.test(l.line));
    const listEnd = lines.findIndex((l, i) => i > first && /oom-kill:/.test(l.line));
    result.otherTasks =
      first < 0
        ? []
        : lines
            .slice(first + 2, listEnd < 0 ? undefined : listEnd)
            .map((l) => /\s(\S+)$/.exec(l.line)?.[1])
            .filter((n) => n && !/^(kwtty|unc-helper|\.unc-helper|kwhotplug|unshare|awk|sleep)$/.test(n));
    result.sigbus =
      JSON.stringify([hogEnd, selfEnd]).includes('"signal":7') ||
      lines.some((l) => /SIGBUS|Bus error/.test(l.line));
    const h = hogEnd as { exitCode?: number; oomKilled?: boolean };
    const s = selfEnd as { exitCode?: number; oomKilled?: boolean };
    result.red =
      gap() >= BEAT_LIMIT ||
      !(h.exitCode === 137 && h.oomKilled) ||
      !(s.exitCode === 137 && !s.oomKilled);
  } catch (error) {
    result.red = true;
    result.error = String((error as Error).message).slice(0, 300);
  }
  emit({ result });
  process.exit(0);
}
