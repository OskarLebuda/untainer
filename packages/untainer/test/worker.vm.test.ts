import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime;

beforeAll(async () => {
  rt = await createRuntime({ images: [helloImage()], worker: true });
});

afterAll(async () => {
  await rt?.shutdown({ timeout: 1000 });
});

test('a runtime with its VM in a worker runs, serves, executes and stops a container', async () => {
  expect(rt.vm.constructor.name).toBe('WorkerKernel');
  const web = await rt.run('hello', { name: 'web' });
  await web.ready({ timeout: 30_000 });
  expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
  expect(await web.exec('/bin/cat', ['/www/index.html'])).toMatchObject({
    stdout: 'hello from untainer\n',
    exitCode: 0,
  });
  expect(await web.stop({ timeout: 500 })).toMatchObject({ signal: null });
});
