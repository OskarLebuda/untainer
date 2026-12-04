import { afterEach, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

test('up starts a service after the ones it depends on are ready, reachable by name', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const order: string[] = [];
  const { db, app } = await rt.up(
    {
      // depends on db: at its own start it copies db's page, by db's name, and serves the copy
      app: {
        image: 'hello',
        dependsOn: ['db'],
        cmd: [
          '/bin/sh',
          '-c',
          'mkdir -p /tmp/www && wget -q -O /tmp/www/index.html http://db:8080/ && exec /bin/httpd -f -p 8081 -h /tmp/www',
        ],
        ports: [8081],
        probe: 'http:8081/',
      },
      db: { image: 'hello' },
    },
    { onStart: (name) => order.push(name) },
  );
  expect(order).toEqual(['db', 'app']);
  expect(db!.name).toBe('db');
  expect(await (await app!.fetch('/', { port: 8081 })).text()).toBe('hello from untainer\n');
});

test('up refuses an unknown dependency and a cycle, starting nothing', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  await expect(rt.up({ a: { image: 'hello', dependsOn: ['nope'] } })).rejects.toMatchObject({
    code: 'ERR_UNSUPPORTED',
    message: expect.stringMatching(/depends on nope/),
  });
  await expect(
    rt.up({
      a: { image: 'hello', dependsOn: ['b'] },
      b: { image: 'hello', dependsOn: ['a'], cmd: ['/bin/sleep', '60'] },
    }),
  ).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED', message: expect.stringMatching(/cycle/) });
  expect(rt.containers()).toEqual([]);
});

test('when a service fails, the ones up already are stopped', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  await expect(
    rt.up({
      web: { image: 'hello' },
      // it exits before its probe passes
      broken: { image: 'hello', dependsOn: ['web'], cmd: ['/bin/false'], probe: 'tcp:9999' },
    }),
  ).rejects.toMatchObject({ code: 'ERR_CONTAINER_EXITED' });
  expect(rt.containers()).toEqual([]);
});
