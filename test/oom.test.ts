import { expect, test, vi } from 'vite-plus/test';
import { ConsoleWatch, guestFailure } from '../src/runtime/oom.ts';

/**
 * Console bytes, as the kernel would send them.
 *
 * @param text - The text.
 * @returns It in UTF-8.
 */
function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
const KILL_130 =
  '[    3.890488] Out of memory: Killed process 130 (awk) total-vm:197868kB, anon-rss:196676kB, file-rss:0kB, shmem-rss:0kB, UID:0 pgtables:424kB oom_score_adj:1\n';

test('the console watch reads kill lines cut anywhere, after what the shell printed', () => {
  const watch = new ConsoleWatch();
  const text = `base ~ # \u001b[6n${KILL_130}[    4.0] something else\n`;
  for (let i = 0; i < text.length; i += 7) watch.feed(encode(text.slice(i, i + 7)));
  expect(watch.kills).toEqual([
    {
      line: KILL_130.slice(KILL_130.indexOf('Out of memory')).trim(),
      pid: 130,
      name: 'awk',
      adj: 1,
    },
  ]);
});

test('kills are found by their tag, and one that comes late is waited for', async () => {
  const watch = new ConsoleWatch();
  watch.feed(encode(KILL_130));
  expect((await watch.killsAfter(0, (k) => k.adj === 1, 0)).map((k) => k.pid)).toEqual([130]);
  // kills before the start do not count
  expect(await watch.killsAfter(1, (k) => k.adj === 1, 0)).toEqual([]);
  const late = watch.killsAfter(1, (k) => k.adj === 2, 1000);
  setTimeout(() => watch.feed(encode(KILL_130.replace('130', '131').replace(':1\n', ':2\n'))), 50);
  expect((await late).map((k) => k.pid)).toEqual([131]);
  expect(await watch.killsAfter(2, () => true, 50)).toEqual([]);
});

test('a guest that does not answer is ERR_OOM when the console just said memory ran out', () => {
  const watch = new ConsoleWatch();
  const silent = new Error('kwtty: no terminal server on vsock port 1022 within 30000 ms');
  expect(guestFailure('run a command', silent, watch, 256)).toMatchObject({ code: 'ERR_VM' });
  watch.feed(
    encode(
      '[    3.9] kthreadd invoked oom-killer: gfp_mask=0x400dc0(GFP_KERNEL_ACCOUNT|__GFP_ZERO), order=2, oom_score_adj=0\n',
    ),
  );
  expect(guestFailure('run a command', silent, watch, 256)).toMatchObject({
    code: 'ERR_OOM',
    message: expect.stringMatching(
      /no longer answers the host after it ran out of memory.*kthreadd.*256 MiB/,
    ),
  });
  // once enough other lines followed, the out-of-memory event is no longer the recent past
  for (let i = 0; i < 200; i++) watch.feed(encode(`[    9.${i}] something else\n`));
  expect(guestFailure('run a command', silent, watch, 256)).toMatchObject({ code: 'ERR_VM' });
});

test('an out-of-memory line is recent for 120 s only', () => {
  vi.useFakeTimers();
  try {
    const watch = new ConsoleWatch();
    const silent = new Error('kwtty: no terminal server on vsock port 1022 within 30000 ms');
    watch.feed(encode(KILL_130));
    vi.advanceTimersByTime(119_000);
    expect(guestFailure('run a command', silent, watch, 256).code).toBe('ERR_OOM');
    vi.advanceTimersByTime(2000);
    expect(guestFailure('run a command', silent, watch, 256).code).toBe('ERR_VM');
  } finally {
    vi.useRealTimers();
  }
});

test('new guest commands wait while memory runs out: until the console is quiet about it for 2 s', async () => {
  vi.useFakeTimers();
  try {
    const watch = new ConsoleWatch();
    let opened = false;
    // open before any line about memory
    await watch.gate();
    watch.feed(encode(KILL_130));
    void watch.gate().then(() => (opened = true));
    await vi.advanceTimersByTimeAsync(1500);
    // the guard's mark, then its kill: each starts the 2 s again
    watch.feed(
      encode(
        '[    4.80] unc-guard: MemAvailable 0 kB under 8192 kB for 1013 ms, asking the kernel to kill\n',
      ),
    );
    await vi.advanceTimersByTimeAsync(1900);
    expect(opened).toBe(false);
    watch.feed(encode(KILL_130));
    await vi.advanceTimersByTimeAsync(1900);
    expect(opened).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(opened).toBe(true);
    // lines that never stop hold them 30 s from the first, at most
    opened = false;
    await vi.advanceTimersByTimeAsync(5000);
    watch.feed(encode(KILL_130));
    void watch.gate().then(() => (opened = true));
    for (let t = 0; t < 29_000; t += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      watch.feed(encode(KILL_130));
    }
    expect(opened).toBe(false);
    await vi.advanceTimersByTimeAsync(1200);
    expect(opened).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
