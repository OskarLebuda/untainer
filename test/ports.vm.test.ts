import { afterEach, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

test('a second container on a port another one holds is ERR_PORT_IN_USE, before it starts', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  // hello's own command listens on its exposed port, 8080
  const web = await rt.run('hello', { name: 'web' });
  await web.ready();
  await expect(rt.run('hello', { name: 'web2' })).rejects.toMatchObject({
    code: 'ERR_PORT_IN_USE',
    message: expect.stringMatching(/port 8080 is taken by container web/),
  });
  expect(rt.containers().map((c) => c.name)).toEqual(['web']);
  // another command does not take the image's ports
  const other = await rt.run('hello', { name: 'other', cmd: ['/bin/sleep', '60'] });
  expect(
    rt
      .containers()
      .map((c) => c.name)
      .sort(),
  ).toEqual(['other', 'web']);
  await other.stop({ timeout: 1000 });
  // once the holder is gone, the port is free
  await web.stop({ timeout: 1000 });
  const again = await rt.run('hello', { name: 'web3' });
  await again.ready();
});

test("another command has neither the image's ports nor its probe", async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  // the image's probe is http:8080/; nothing listens there, and ready() does not wait for it
  const sleeper = await rt.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '60'] });
  await sleeper.ready({ timeout: 2000 });
  // and 8080 is free for the image's own command
  const web = await rt.run('hello', { name: 'web' });
  await web.ready();
});

test('ports given to run() are held the same way', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  await rt.run('hello', { name: 'a', cmd: ['/bin/sleep', '60'], ports: [9000] });
  await expect(
    rt.run('hello', { name: 'b', cmd: ['/bin/sleep', '60'], ports: [9001, 9000] }),
  ).rejects.toMatchObject({ code: 'ERR_PORT_IN_USE', message: expect.stringMatching(/port 9000/) });
  await rt.run('hello', { name: 'c', cmd: ['/bin/sleep', '60'], ports: [9001] });
});
