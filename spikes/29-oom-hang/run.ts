// How often does the guest stop answering after it runs out of memory? The scenario of
// test/memory.vm.test.ts ("the kernel kills the largest process"), N times, through the public
// API only (so the same script measures every version of the runtime): a VM of 256 MiB, one
// container's awk holds 192 MiB, 3 s later a second container's awk grows 1 MiB at a time until
// the kernel kills it too.
//
//   node spikes/29-oom-hang/run.ts [runs] [label]
//   MIN_FREE_KBYTES=16384 node spikes/29-oom-hang/run.ts 60 min-free-16384
//   WORKER=1 node spikes/29-oom-hang/run.ts 60 worker
//
// Each run is a child process (`--child`), killed after 180 s: a guest kernel that loops without
// giving the thread back stops the host's event loop with it when the VM runs on the main thread,
// so no timer of the run itself would fire. The child sends its events as JSON lines as they
// come (the console's out-of-memory lines, the result), so a run that is killed still says what
// it got to. MIN_FREE_KBYTES sets vm.min_free_kbytes in the guest right after boot; WORKER=1 runs
// the VM in a worker thread. POLL=exec or POLL=connect has a third container asked something
// every 100 ms meanwhile. GUARD=off turns the runtime's memory guard off, GUARD=KB/MS sets it. VMSTAT=1 adds the guest's reclaim counters (/proc/vmstat) from
// before the first container and after the run, when the guest answers. With POLL=exec each
// exec() has a timeout of POLL_TIMEOUT ms (10000 by default), and the run records each poll that
// failed (`pollErrors`: host ms since the second container started, and the error code), and the
// polls after the first timeout (`afterLost`: how many passed, and the errors). Console lines are
// recorded with the same clock (`consoleAt`). JITTER=1 starts polling 0 to 100 ms late and waits
// 50 to 150 ms between polls, so that the polls do not fall at the same moments in every run; a
// poll that passed but took more than 1 s is recorded (`slowPolls`: when it was asked, and for
// how long), which is how a poll the runtime held back shows.
//
// Per run: `hang` when the guest stops working: either container does not end within 120 s of
// the second one's start, `echo ok` through exec() gets no answer within 35 s afterwards, or the
// child had to be killed (`blocked`: its event loop stood still). Kept apart from that:
//   - stallMs: the longest the child's event loop stood still (a 100 ms interval, late);
//   - kernelEvents: out-of-memory events a kernel thread or kwtty invoked for an allocation of
//     order >= 1 (`kthreadd invoked oom-killer: ... order=2`), the one that fails in every hang
//     seen so far;
//   - attributed: both exits say oomKilled, the first container's kill line is the first kill on
//     the console (the largest process when memory first runs out), the second's another one.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const CHILD_LIMIT = 180_000;

if (process.argv[2] === '--child') await child();
else await parent();

/**
 * Run the child once per run and sum up.
 *
 * @returns Nothing.
 */
async function parent(): Promise<void> {
  const runs = Number(process.argv[2] ?? 10);
  const label = process.argv[3] ?? 'run';
  const sum = {
    hangs: 0,
    blocked: 0,
    attributed: 0,
    runsWithKernelEvents: 0,
    kernelEvents: 0,
    guardKills: 0,
    kernelOoms: 0,
  };
  for (let run = 1; run <= runs; run++) {
    const started = Date.now();
    const p = spawn(process.execPath, [import.meta.filename, '--child'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const consoleLines: string[] = [];
    const consoleAt: string[] = [];
    let result: Record<string, unknown> | undefined;
    const lines = createInterface({ input: p.stdout! });
    lines.on('line', (line) => {
      try {
        const event = JSON.parse(line) as {
          console?: string;
          at?: number;
          result?: Record<string, unknown>;
        };
        if (event.console) consoleLines.push(event.console);
        if (event.console && /unc-guard|Killed process|invoked oom-killer|untainer:/.test(event.console)) {
          consoleAt.push(`${event.at} ${event.console.slice(0, 90)}`);
        }
        if (event.result) result = event.result;
      } catch {
        // not ours
      }
    });
    const timer = setTimeout(() => p.kill('SIGKILL'), CHILD_LIMIT);
    await new Promise((resolve) => p.on('exit', resolve));
    clearTimeout(timer);
    const out: Record<string, unknown> = result ?? { blocked: true, hang: true };
    const kernel = consoleLines.filter((l) =>
      /(kthreadd|kwtty|kworker\S*) invoked oom-killer:.*order=[1-9]/.test(l),
    );
    out.kernelEvents = kernel.length;
    // who asked for each kill: the guard (sysrq "f", order=-1) or the kernel itself
    out.guardKills = consoleLines.filter((l) => /unc-guard:/.test(l)).length;
    out.kernelOoms = consoleLines.filter((l) => /invoked oom-killer:.*order=\d/.test(l)).length;
    out.invokers = consoleLines
      .map((l) => / (\S+) invoked oom-killer:.*order=(\d+)/.exec(l))
      .filter((m) => m !== null)
      .map((m) => `${m[1]}/${m[2]}`);
    if (out.hang) out.consoleTail = consoleLines.slice(-4);
    if (out.pollErrors) out.consoleAt = consoleAt;
    out.run = run;
    out.ms = Date.now() - started;
    sum.hangs += out.hang ? 1 : 0;
    sum.blocked += out.blocked ? 1 : 0;
    sum.attributed += out.attributed ? 1 : 0;
    sum.kernelEvents += kernel.length;
    sum.runsWithKernelEvents += kernel.length ? 1 : 0;
    sum.guardKills += out.guardKills as number;
    sum.kernelOoms += out.kernelOoms as number;
    console.log(JSON.stringify(out));
  }
  console.log(
    JSON.stringify({
      label,
      minFree: process.env.MIN_FREE_KBYTES ? Number(process.env.MIN_FREE_KBYTES) : undefined,
      worker: process.env.WORKER === '1' || undefined,
      guard: process.env.GUARD,
      poll: process.env.POLL,
      runs,
      ...sum,
    }),
  );
}

/**
 * One run.
 *
 * @returns Nothing; it prints its events and exits.
 */
async function child(): Promise<void> {
  const { createRuntime } = await import('../../packages/untainer/src/node.ts');
  const { helloImage } = await import('../../packages/untainer/test/support/images.ts');
  const HOLD =
    'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }';
  const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
  const emit = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const image = await helloImage();
  const { memoryMiB: _, ...profile } = image.manifest.profile ?? {};
  const unmeasured = { ...image, manifest: { ...image.manifest, profile } };
  const minFree = process.env.MIN_FREE_KBYTES;
  const result: Record<string, unknown> = {};

  let stallMs = 0;
  let last = Date.now();
  // the clock of the poll and console times: the second container's start
  let t0 = Date.now();
  const beat = setInterval(() => {
    const now = Date.now();
    stallMs = Math.max(stallMs, now - last - 100);
    last = now;
  }, 100);

  const guard = process.env.GUARD;
  const rt = await createRuntime({
    images: [unmeasured],
    memoryMiB: 256,
    worker: process.env.WORKER === '1',
    // GUARD=off, or GUARD=<belowKiB>/<forMs>; unset: the runtime's default (if it has a guard)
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
  let consoleText = '';
  let rest = '';
  const reader = rt.vm.output.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      consoleText += text;
      rest += text;
      const lines = rest.split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        if (/invoked oom-killer|Killed process|Power down|panic|BUG|rcu|unc-guard|sysrq/.test(line)) {
          emit({ console: line.trim(), at: Date.now() - t0 });
        }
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
   * The pid in a kill line.
   *
   * @param line - `... Killed process <pid> (<name>) ...`, or undefined.
   * @returns The pid, or undefined.
   */
  const pidOf = (line: string | undefined): number | undefined => {
    const m = /Killed process (\d+)/.exec(line ?? '');
    return m ? Number(m[1]) : undefined;
  };

  try {
    if (minFree) {
      await rt.vm.exec('/bin/sh', ['-c', `echo ${minFree} > /proc/sys/vm/min_free_kbytes`], {
        user: 'root',
      });
      const r = await rt.vm.exec('/bin/cat', ['/proc/sys/vm/min_free_kbytes'], { user: 'root' });
      result.minFree = Number(r.stdout.trim());
    }
    const vmstat = async () => {
      const r = await rt.vm.exec(
        '/bin/sh',
        ['-c', 'grep -E "^(pgmajfault|workingset_refault_file|pgscan_direct|pgsteal_direct|allocstall_normal|oom_kill) " /proc/vmstat; cat /proc/pressure/memory 2>/dev/null | head -1'],
        { user: 'root' },
      );
      return r.stdout.trim().replace(/\n/g, '; ');
    };
    if (process.env.VMSTAT === '1') result.vmstatBefore = await vmstat();
    const victim = await rt.run('hello', { name: 'victim', cmd: ['/bin/awk', HOLD] });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // POLL=exec or POLL=connect: a third container is asked something every 100 ms while
    // memory runs out, as ready()'s probes and an application's own exec() calls would
    const poll = process.env.POLL;
    const poller = poll
      ? await rt.run('hello', { name: 'poller', cmd: ['/bin/sleep', '1000'] })
      : undefined;
    let polling = Boolean(poller);
    let polls = 0;
    const pollTimeout = Number(process.env.POLL_TIMEOUT ?? 10_000);
    const pollErrors: string[] = [];
    let lostAt: number | undefined;
    const afterLost = { passed: 0, errors: [] as string[] };
    const slowPolls: string[] = [];
    const jitter = process.env.JITTER === '1';
    const pollLoop = (async () => {
      if (jitter) await new Promise((resolve) => setTimeout(resolve, Math.random() * 100));
      while (polling) {
        polls++;
        const issued = Date.now() - t0;
        await (poll === 'connect'
          ? poller!.connect(9).then((s) => s.close())
          : poller!.exec('/bin/true', [], { timeout: pollTimeout })
        ).then(
          () => {
            const took = Date.now() - t0 - issued;
            if (took > 1000) slowPolls.push(`${issued}+${took}`);
            if (lostAt !== undefined) afterLost.passed++;
          },
          (error: Error & { code?: string }) => {
            const code = error.code ?? error.message.slice(0, 40);
            if (poll === 'connect' && code === 'ECONNREFUSED') {
              if (lostAt !== undefined) afterLost.passed++;
              return;
            }
            pollErrors.push(`${issued}..${Date.now() - t0} ${code}`);
            if (lostAt !== undefined) afterLost.errors.push(code);
            if (code === 'ERR_TIMEOUT' && lostAt === undefined) lostAt = issued;
          },
        );
        // a VM taken as gone fails every call at once: no point in asking again
        if (pollErrors.at(-1)?.match(/ERR_(VM|OOM)$/)) break;
        await new Promise((resolve) => setTimeout(resolve, jitter ? 50 + Math.random() * 100 : 100));
      }
    })();
    t0 = Date.now();
    const hog = await rt.run('hello', { name: 'hog', cmd: ['/bin/awk', GROW] });
    const ends = await within(Promise.all([victim.wait(), hog.wait()]), 120_000);
    // with a lost exec(), go on polling until the next calls show whether the guest answers
    if (lostAt !== undefined) await within(pollLoop, 70_000);
    polling = false;
    await within(pollLoop, 35_000);
    if (poll) {
      result.polls = polls;
      if (pollErrors.length) result.pollErrors = pollErrors;
      if (slowPolls.length) result.slowPolls = slowPolls;
      if (lostAt !== undefined) result.afterLost = afterLost;
    }
    if (ends === 'timeout') {
      result.ends = 'timeout';
    } else {
      const [v, h] = ends;
      result.ends = [v.exitCode ?? `signal ${v.signal}`, h.exitCode ?? `signal ${h.signal}`];
      result.oomKilled = [Boolean(v.oomKilled), Boolean(h.oomKilled)];
      const kills = [...consoleText.matchAll(/Killed process (\d+)/g)].map((m) => Number(m[1]));
      const hogPid = pidOf(h.oomMessage);
      result.attributed = Boolean(
        v.oomKilled &&
        h.oomKilled &&
        pidOf(v.oomMessage) === kills[0] &&
        hogPid !== undefined &&
        hogPid !== kills[0] &&
        kills.includes(hogPid),
      );
    }
    result.echo = await within(
      rt.vm.exec('/bin/echo', ['ok'], { user: 'root' }).then(
        (r) => r.stdout.trim(),
        (error: Error) => `error: ${error.message.slice(0, 80)}`,
      ),
      35_000,
    );
    result.hang = result.ends === 'timeout' || result.echo !== 'ok';
    if (result.echo !== 'ok') {
      // the console has a shell of its own, which needs no terminal server: ask it about kwtty
      const mark = consoleText.length;
      rt.vm.write(
        'echo DIAG-START; for p in $(pidof kwtty); do echo "kwtty $p $(grep State /proc/$p/status)"; ' +
          'echo "kwtty-fd $(ls -l /proc/$p/fd | grep -c socket) sockets"; ' +
          'cat /proc/$p/stack 2>/dev/null | sed "s/^/kwtty-stack /"; done; ' +
          'grep -E "MemAvailable|MemFree" /proc/meminfo; echo DIAG-END\n',
      );
      // the typed line echoes back too: the end is the line that is DIAG-END alone
      await within(
        new Promise<void>((resolve) => {
          const t = setInterval(() => {
            if (!/^DIAG-END\r?$/m.test(consoleText.slice(mark))) return;
            clearInterval(t);
            resolve();
          }, 200);
        }),
        10_000,
      );
      result.diag = consoleText
        .slice(mark)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^kwtty[- ]|Mem(Available|Free)/.test(l));
      // init starts kwtty again once it is gone: does that bring the guest back?
      rt.vm.write('kill -9 $(pidof kwtty)\n');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      result.echoAfterRestart = await within(
        rt.vm.exec('/bin/echo', ['ok'], { user: 'root' }).then(
          (r) => r.stdout.trim(),
          (error: Error) => `error: ${error.message.slice(0, 80)}`,
        ),
        35_000,
      );
    }
    if (process.env.VMSTAT === '1' && result.echo === 'ok') {
      result.vmstatAfter = await within(vmstat(), 35_000);
    }
  } catch (error) {
    const e = error as Error & { code?: string };
    result.error = `${e.code ?? ''} ${e.message.slice(0, 200)}`;
    result.hang = true;
  }
  clearInterval(beat);
  result.stallMs = stallMs;
  emit({ result });
  await within(
    rt.shutdown({ timeout: 1000 }).catch(() => {}),
    5000,
  );
  process.exit(0);
}
