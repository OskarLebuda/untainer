import { afterAll, beforeAll, expect, test } from 'vitest';
import { createRuntime, type Container, type Runtime } from 'untainer';

let rt: Runtime;
let web: Container;

beforeAll(async () => {
  rt = await createRuntime({ images: ['gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844'] });
  web = await rt.run('hello');
  await web.ready();
}, 120_000);

afterAll(() => rt?.shutdown());

test('the page', async () => {
  const res = await web.fetch('/');
  expect(await res.text()).toBe('hello from untainer\n');
});

test('a command in the container', async () => {
  const r = await web.exec('cat', ['/www/index.html']);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain('hello from untainer');
});
