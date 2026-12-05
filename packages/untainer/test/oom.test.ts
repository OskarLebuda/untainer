import { expect, test } from 'vite-plus/test';
import { ConsoleWatch } from '../src/runtime/oom.ts';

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

test('a kill is found by its tag, and one that comes late is waited for', async () => {
  const watch = new ConsoleWatch();
  watch.feed(encode(KILL_130));
  expect((await watch.killAfter(0, (k) => k.adj === 1, 0))?.pid).toBe(130);
  // kills before the start do not count
  expect(await watch.killAfter(1, (k) => k.adj === 1, 0)).toBeUndefined();
  const late = watch.killAfter(1, (k) => k.adj === 2, 1000);
  setTimeout(() => watch.feed(encode(KILL_130.replace('130', '131').replace(':1\n', ':2\n'))), 50);
  expect((await late)?.pid).toBe(131);
  expect(await watch.killAfter(2, () => true, 50)).toBeUndefined();
});
