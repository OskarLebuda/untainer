import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vite-plus/test';
import { defaultCacheDir } from '../src/build/build.ts';
import { UntainerError } from '../src/core/errors.ts';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';
import type { Image } from '../src/types/image.ts';

let rt: Runtime | undefined;
/** The guest's console in the current test: printed when it fails, to see what it hung on. */
const console_: string[] = [];

afterEach(async (ctx) => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
  if (ctx.task.result?.state === 'fail') {
    console.log(`guest console, last 200 lines:\n${console_.slice(-200).join('\n')}`);
  }
  console_.length = 0;
});

/**
 * A runtime whose guest console (and unkernel's host diagnostics) the test keeps, from boot on.
 *
 * @param options - As for `createRuntime()`.
 * @returns The runtime.
 */
async function runtime(options: Parameters<typeof createRuntime>[0]): Promise<Runtime> {
  const r = await createRuntime({ ...options, log: (line) => console_.push(`[host] ${line}`) });
  const reader = r.vm.output.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
      const lines = rest.split('\n');
      rest = lines.pop()!;
      console_.push(...lines);
    }
  })().catch(() => {});
  return r;
}

/**
 * The hello image without `profile.memoryMiB` (its build may have measured one).
 *
 * @returns The image.
 */
async function unmeasured(): Promise<Image> {
  const image = await helloImage();
  const { memoryMiB: _, ...profile } = image.manifest.profile ?? {};
  return { ...image, manifest: { ...image.manifest, profile } };
}

/**
 * The hello image with `profile.memoryMiB` set.
 *
 * @param memoryMiB - The memory it says it needs.
 * @returns The image.
 */
async function needing(memoryMiB: number): Promise<Image> {
  const image = await helloImage();
  return {
    ...image,
    manifest: { ...image.manifest, profile: { ...image.manifest.profile, memoryMiB } },
  };
}

test('a runtime boots with the memory its images say they need', async () => {
  rt = await runtime({ images: [await needing(192), await needing(128)] });
  expect(rt.vm.memoryMiB).toBe(320);
  // the kernel's reserve is raised for a small VM (untainer-spec/spikes/29-oom-hang/)
  const minFree = await rt.vm.exec('/bin/cat', ['/proc/sys/vm/min_free_kbytes'], { user: 'root' });
  expect(minFree.stdout.trim()).toBe('4096');
});

test('an image without profile.memoryMiB keeps the default of 1024 MiB', async () => {
  rt = await runtime({ images: [await needing(192), await unmeasured()] });
  expect(rt.vm.memoryMiB).toBe(1024);
});

test('memoryMiB given explicitly wins', async () => {
  rt = await runtime({ images: [await needing(192)], memoryMiB: 256 });
  expect(rt.vm.memoryMiB).toBe(256);
});

test('a container that runs the guest out of memory says so', async () => {
  rt = await runtime({ images: [await unmeasured()], memoryMiB: 96 });
  // a string that doubles until memory runs out
  const hog = { cmd: ['/bin/awk', 'BEGIN { s = "x"; while (1) s = s s }'], probe: 'tcp:1' };
  const waited = await rt.run('hello', { name: 'hog', ...hog });
  expect(await waited.wait()).toMatchObject({ exitCode: 137, oomKilled: true });
  expect((await waited.wait()).oomMessage).toMatch(/Out of memory: Killed process \d+ \(awk\)/);
  const probed = await rt.run('hello', { name: 'hog-again', ...hog });
  await expect(probed.ready({ timeout: 60_000 })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_OOM', message: expect.stringMatching(/96 MiB/) }),
  );
  // the VM is still usable
  expect((await rt.vm.exec('/bin/echo', ['ok'], { user: 'root' })).stdout.trim()).toBe('ok');
});

test('a container stopped with SIGKILL is not out of memory', async () => {
  rt = await runtime({ images: [await unmeasured()], memoryMiB: 96 });
  const c = await rt.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '1000'] });
  expect(await c.stop({ signal: 'KILL' })).not.toHaveProperty('oomKilled');
});

// memory is one pool for the whole VM: the kernel kills the largest process, wherever it runs
test('the kernel kills the largest process, in whichever container; each kill goes to its owner', async () => {
  rt = await runtime({ images: [await unmeasured()], memoryMiB: 256 });
  // holds three strings of 64 MiB, then idles
  const victim = await rt.run('hello', {
    name: 'victim',
    cmd: [
      '/bin/awk',
      'BEGIN { s = "x"; for (i = 0; i < 26; i++) s = s s; u = s "a"; v = s "b"; while (1) system("sleep 1") }',
    ],
  });
  await new Promise((r) => setTimeout(r, 3000));
  // grows 1 MiB at a time: smaller than the victim when memory runs out
  const hog = await rt.run('hello', {
    name: 'hog',
    cmd: [
      '/bin/awk',
      'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }',
    ],
  });
  const victimEnd = await victim.wait();
  expect(victimEnd).toMatchObject({ exitCode: 137, oomKilled: true });
  // the hog runs on, and is killed itself once memory runs out again
  const hogEnd = await hog.wait();
  expect(hogEnd).toMatchObject({ exitCode: 137, oomKilled: true });
  /**
   * The pid in an exit status's kernel line.
   *
   * @param s - The exit status.
   * @returns The pid, as text.
   */
  const pid = (s: { oomMessage?: string }) => /Killed process (\d+)/.exec(s.oomMessage ?? '')?.[1];
  expect(pid(victimEnd)).toBeDefined();
  expect(pid(hogEnd)).toBeDefined();
  expect(pid(victimEnd)).not.toBe(pid(hogEnd));
});

/**
 * The two ends of the next test this machine has seen, by platform and VM mode: kept in the cache
 * directory, so that their counts say how often the guest's connection is lost
 * (`tools/memory-outcomes.ts` prints them at the end of `pnpm test:vm`).
 */
const OUTCOMES = join(defaultCacheDir(), 'test-outcomes', 'memory-sigkill.jsonl');
const mode = `${process.platform}-${process.arch} ${process.env.UNTAINER_WORKER === '0' ? 'inline' : 'worker'}`;

test('a container killed by SIGKILL is not out of memory because another container was', async () => {
  rt = await runtime({ images: [await unmeasured()], memoryMiB: 96 });
  // kills itself with SIGKILL a while after the other container ran out of memory
  const selfKill = await rt.run('hello', {
    name: 'self-kill',
    cmd: ['/bin/sh', '-c', 'sleep 3; kill -9 $$'],
  });
  const hog = await rt.run('hello', {
    name: 'hog',
    cmd: [
      '/bin/awk',
      'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }',
    ],
  });
  let outcome: 'normal' | 'lost connection';
  try {
    expect(await hog.wait()).toMatchObject({ exitCode: 137, oomKilled: true });
    const end = await selfKill.wait();
    expect(end.exitCode).toBe(137);
    expect(end).not.toHaveProperty('oomKilled');
    outcome = 'normal';
  } catch (error) {
    // The one other end accepted: unkernel's vsock can stop for good once the guest's memory has
    // stayed at zero for a moment, its kernel running on (untainer-spec/docs/upstream/oom-fork-guest-stops-answering.md,
    // untainer-spec/docs/findings.md "The connection that does not come back"); the runtime then ends with this
    // error. UNTAINER_STRICT_OOM=1 (the nightly run on the newest unkernel) accepts only the
    // normal end, to see when unkernel no longer loses it.
    const lost =
      error instanceof UntainerError &&
      error.code === 'ERR_OOM' &&
      error.message.startsWith('the guest no longer answers the host');
    if (!lost || process.env.UNTAINER_STRICT_OOM === '1') throw error;
    outcome = 'lost connection';
  }
  console.log(`memory: the SIGKILL test ended: ${outcome}`);
  mkdirSync(join(OUTCOMES, '..'), { recursive: true });
  appendFileSync(OUTCOMES, `${JSON.stringify({ at: new Date().toISOString(), mode, outcome })}\n`);
});

test('the memory guard kills the largest process, or holds back when the kernel did', async () => {
  // a guard that takes any stall on memory for a shortage decides within 200 ms of the first
  // stall; in this scenario the kernel often kills the awk itself first (untainer-spec's
  // spikes/46-guard-race/): the guard then holds back instead of a second kill, which would take
  // the next largest process
  rt = await runtime({
    images: [await unmeasured()],
    memoryMiB: 256,
    memoryGuard: { belowKiB: 1 << 30, forMs: 200 },
  });
  const hog = await rt.run('hello', {
    name: 'hog',
    cmd: [
      '/bin/awk',
      'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }',
    ],
  });
  expect(await hog.wait()).toMatchObject({ exitCode: 137, oomKilled: true });
  const text = console_.join('\n');
  const guardFirst = /unc-guard: MemAvailable \d+ kB under \d+ kB for \d+ ms, asking/.exec(text);
  // the kernel's own killer, whichever process's allocation invoked it (sysrq's is order=-1)
  const kernelFirst = /^.* invoked oom-killer: .*order=\d/m.exec(text);
  if (kernelFirst && (!guardFirst || kernelFirst.index < guardFirst.index)) {
    // the kernel was first: the guard saw its kill and asked for none after it
    expect(text).toMatch(/unc-guard: the kernel killed \d+ meanwhile: no kill/);
    const after = text.slice(kernelFirst.index);
    const next = /unc-guard: (.*)/.exec(after)?.[1];
    expect(next).toMatch(/^the kernel killed \d+ meanwhile: no kill/);
  } else {
    // the guard was first: its kill took the awk
    expect(guardFirst).not.toBeNull();
    expect(text.slice(guardFirst!.index)).toMatch(/Killed process \d+ \(awk\)/);
  }
  // the guard and the guest's terminal server are never what the kernel kills
  const adj = await rt.vm.exec(
    '/bin/sh',
    [
      '-c',
      'for p in $(pidof unc-helper) $(pidof kwtty); do cat /proc/$p/oom_score_adj; done | sort -u',
    ],
    { user: 'root' },
  );
  expect(adj.stdout.trim()).toBe('-1000');
});

test("a container's unshare and init are killed last; its command carries its tag", async () => {
  rt = await runtime({ images: [await unmeasured()], memoryMiB: 256 });
  for (const init of [false, true]) {
    const c = await rt.run('hello', { name: `sleeper-${init}`, cmd: ['/bin/sleep', '1000'], init });
    const adj = await rt.vm.exec(
      '/bin/sh',
      [
        '-c',
        'for p in $(pidof unshare) $(pidof .unc-helper) $(pidof sleep); do ' +
          'echo "$(cat /proc/$p/comm) $(cat /proc/$p/oom_score_adj)"; done',
      ],
      { user: 'root' },
    );
    const tag = Number(/^sleep (\d+)$/m.exec(adj.stdout)?.[1]);
    expect(tag).toBeGreaterThan(0);
    expect(adj.stdout.trim().split('\n').sort()).toEqual(
      [`sleep ${tag}`, 'unshare -900', ...(init ? ['.unc-helper -900'] : [])].sort(),
    );
    await c.stop({ signal: 'KILL' });
  }
  // the same for unkernel's own: kwhotplug and the console's shell
  const vm = await rt.vm.exec(
    '/bin/sh',
    [
      '-c',
      'for p in $(pidof kwhotplug) $(pidof sh); do c=$(head -c 1 /proc/$p/cmdline); ' +
        '[ "$(cat /proc/$p/comm)" = kwhotplug ] || [ "$c" = - ] && ' +
        'echo "$(cat /proc/$p/comm) $(cat /proc/$p/oom_score_adj)"; done; true',
    ],
    { user: 'root' },
  );
  expect(vm.stdout.trim().split('\n').sort()).toEqual(['kwhotplug -900', 'sh -900']);
});
