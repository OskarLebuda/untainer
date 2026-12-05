import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';
import { helloImageDir } from './support/images.ts';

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

test('images by path: in images, and in run()', async () => {
  const dir = await helloImageDir();
  const byList = await createRuntime({ images: [dir] });
  try {
    const web = await byList.run('hello', { name: 'listed' });
    await web.ready({ timeout: 30_000 });
    await web.stop({ timeout: 500 });
  } finally {
    await byList.shutdown({ timeout: 1000 });
  }
  const byRun = await createRuntime();
  try {
    const web = await byRun.run(dir.startsWith('/') ? dir : `./${dir}`, { name: 'by-path' });
    await web.ready({ timeout: 30_000 });
    expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
    await web.stop({ timeout: 500 });
  } finally {
    await byRun.shutdown({ timeout: 1000 });
  }
});

test('the VM runs in a worker by default, and on this thread when asked (or with UNTAINER_WORKER=0)', async () => {
  const byDefault = await createRuntime();
  const inline = await createRuntime({ worker: false });
  try {
    expect(byDefault.worker).toBe(process.env.UNTAINER_WORKER !== '0');
    expect(inline.worker).toBe(false);
    expect(rt.worker).toBe(true);
  } finally {
    await byDefault.shutdown({ timeout: 1000 });
    await inline.shutdown({ timeout: 1000 });
  }
});
