// How often does the guest stop answering after it runs out of memory? The scenario of
// test/memory.vm.test.ts ("the kernel kills the largest process"), N times, one fresh runtime per
// run, through the public API only (so the same script measures every version of the runtime):
// a VM of 256 MiB, one container's awk holds 192 MiB, 3 s later a second container's awk grows
// 1 MiB at a time until the kernel kills it too.
//
//   node spikes/29-oom-hang/run.ts [runs] [label]
//   MIN_FREE_KBYTES=16384 node spikes/29-oom-hang/run.ts 60 min-free-16384
//
// MIN_FREE_KBYTES sets vm.min_free_kbytes in the guest right after boot (before any container).
// Prints one JSON line per run and a summary. A run "hangs" when the guest stops working: either
// container does not end within 120 s of the second one's start, or `echo ok` through exec()
// gets no answer within 35 s afterwards. Kept apart from that:
//   - kernel: out-of-memory events a kernel thread or kwtty invoked for an order >= 1 allocation
//     (`kthreadd invoked oom-killer: ... order=2`), the allocation that fails in every hang seen;
//   - attributed: both exits say oomKilled, the first container's kill line is the first kill in
//     the console (it holds the largest process when memory first runs out) and the second's is
//     another one.
import { createRuntime } from '../../packages/untainer/src/node.ts';
import { helloImage } from '../../packages/untainer/test/support/images.ts';

const runs = Number(process.argv[2] ?? 10);
const label = process.argv[3] ?? 'run';
const minFree = process.env.MIN_FREE_KBYTES;
const HOLD =
  'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }';
const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';

const image = await helloImage();
const { memoryMiB: _, ...profile } = image.manifest.profile ?? {};
const unmeasured = { ...image, manifest: { ...image.manifest, profile } };

/**
 * Wait for a promise, at most `ms`.
 *
 * @param p - The promise.
 * @param ms - Milliseconds.
 * @returns Its value, or 'timeout'.
 */
function within<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(resolve, ms, 'timeout');
    }),
  ]);
}

/**
 * The pid in a kill line.
 *
 * @param line - `... Killed process <pid> (<name>) ...`, or undefined.
 * @returns The pid, or undefined.
 */
function pidOf(line: string | undefined): number | undefined {
  const m = /Killed process (\d+)/.exec(line ?? '');
  return m ? Number(m[1]) : undefined;
}

let hangs = 0;
let kernelEvents = 0;
let runsWithKernelEvents = 0;
let attributed = 0;
for (let run = 1; run <= runs; run++) {
  const started = Date.now();
  const rt = await createRuntime({ images: [unmeasured], memoryMiB: 256 });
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
  const result: Record<string, unknown> = { run };
  try {
    if (minFree) {
      await rt.vm.exec('/bin/sh', ['-c', `echo ${minFree} > /proc/sys/vm/min_free_kbytes`], {
        user: 'root',
      });
      const r = await rt.vm.exec('/bin/cat', ['/proc/sys/vm/min_free_kbytes'], { user: 'root' });
      result.minFree = Number(r.stdout.trim());
    }
    const victim = await rt.run('hello', { name: 'victim', cmd: ['/bin/awk', HOLD] });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const hog = await rt.run('hello', { name: 'hog', cmd: ['/bin/awk', GROW] });
    const deadline = within(Promise.all([victim.wait(), hog.wait()]), 120_000);
    const ends = await deadline;
    if (ends === 'timeout') {
      result.ends = 'timeout';
    } else {
      const [v, h] = ends;
      result.ends = [v.exitCode ?? `signal ${v.signal}`, h.exitCode ?? `signal ${h.signal}`];
      result.oomKilled = [Boolean(v.oomKilled), Boolean(h.oomKilled)];
      const kills = [...consoleText.matchAll(/Killed process (\d+)/g)].map((m) => Number(m[1]));
      const ok =
        v.oomKilled &&
        h.oomKilled &&
        pidOf(v.oomMessage) === kills[0] &&
        pidOf(h.oomMessage) !== undefined &&
        pidOf(h.oomMessage) !== kills[0] &&
        kills.includes(pidOf(h.oomMessage)!);
      result.attributed = Boolean(ok);
      if (ok) attributed++;
    }
    const echo = await within(
      rt.vm.exec('/bin/echo', ['ok'], { user: 'root' }).then(
        (r) => r.stdout.trim(),
        (error: Error) => `error: ${error.message.slice(0, 80)}`,
      ),
      35_000,
    );
    result.echo = echo;
    result.hang = result.ends === 'timeout' || echo !== 'ok';
  } catch (error) {
    const e = error as Error & { code?: string };
    result.error = `${e.code ?? ''} ${e.message.slice(0, 160)}`;
    result.hang = true;
  }
  const events = consoleText
    .split('\n')
    .filter((l) => /(kthreadd|kwtty|kworker[^ ]*) invoked oom-killer:.*order=[1-9]/.test(l));
  result.kernelEvents = events.length;
  kernelEvents += events.length;
  if (events.length) runsWithKernelEvents++;
  result.invokers = consoleText
    .split('\n')
    .map((l) => / ([\w/:.-]+) invoked oom-killer:.*order=(\d+)/.exec(l))
    .filter(Boolean)
    .map((m) => `${m![1]}/${m![2]}`);
  if (result.hang) {
    hangs++;
    result.consoleTail = consoleText.split('\n').slice(-8).join('\n');
  }
  await rt.shutdown({ timeout: 1000 }).catch(() => {});
  result.ms = Date.now() - started;
  console.log(JSON.stringify(result));
}
console.log(
  JSON.stringify({
    label,
    minFree: minFree ? Number(minFree) : undefined,
    runs,
    hangs,
    attributed,
    runsWithKernelEvents,
    kernelEvents,
  }),
);
