// A wisp network on Node: a container reaches a server outside the VM through a wisp server.
// The same in browsers is in test/browser.browser.test.ts.
import { afterAll, afterEach, beforeAll, expect, test } from 'vite-plus/test';
import { createRuntime, wispBackend, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';
import { serveOutside } from './support/outside.ts';
import type { Outside } from './support/types.ts';

let outside: Outside;
let rt: Runtime | undefined;

beforeAll(async () => {
  outside = await serveOutside();
});

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

afterAll(async () => {
  await outside?.close();
});

test('a container reaches a server outside through a wisp server', async () => {
  rt = await createRuntime({ images: [await helloImage()], net: wispBackend(outside.wisp) });
  const web = await rt.run('hello', { name: 'web' });
  await web.ready();
  /**
   * Run a script in the container.
   *
   * @param script - The script.
   * @returns Its output and exit code.
   */
  const sh = (script: string) => web.exec('sh', ['-c', script], { timeout: 30_000 });
  const base = `http://outside.test:${outside.port}`;
  expect((await sh(`wget -qO- -T 10 ${base}/hello`)).stdout).toBe('hello from outside\n');
  expect((await sh(`wget -qO- -T 10 --post-data=posted ${base}/echo`)).stdout).toBe('posted');
  // what the wisp server refuses or cannot resolve fails in the container
  expect((await sh(`wget -qO- -T 10 http://blocked.test:${outside.port}/hello`)).exitCode).toBe(1);
  expect((await sh('wget -qO- -T 10 http://nowhere.invalid/')).exitCode).toBe(1);
});
