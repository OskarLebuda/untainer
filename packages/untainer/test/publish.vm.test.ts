import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, expect, test } from 'vite-plus/test';
import { createRuntime, publishPort, type Runtime } from '../src/node.ts';
import { helloImage, helloImageDir } from './support/images.ts';

const run = promisify(execFile);
const cli = new URL('../src/cli/index.ts', import.meta.url).pathname;
let rt: Runtime | undefined;

afterAll(async () => {
  await rt?.shutdown({ timeout: 1000 });
});

/**
 * A port nothing listens on right now.
 *
 * @returns The port.
 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('publishPort passes host connections to the container', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const web = await rt.run('hello', { name: 'web' });
  await web.ready({ timeout: 30_000 });
  const port = await publishPort(web, { hostPort: 0, containerPort: 8080 });
  expect(port.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  // several requests, some at once
  const answers = await Promise.all(
    Array.from({ length: 4 }, () => fetch(port.url).then((r) => r.text())),
  );
  expect(answers).toEqual(Array(4).fill('hello from untainer\n'));
  await expect(publishPort(web, { hostPort: port.hostPort, containerPort: 8080 })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_PORT_IN_USE' }),
  );
  await port.close();
});

test('untainer run -p serves the container on the host, and a taken port fails before the boot', async () => {
  const dir = await helloImageDir();
  const port = await freePort();
  const child = spawn(process.execPath, [cli, 'run', dir, '-p', `${port}:8080`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr += d));
  try {
    for (let i = 0; i < 200 && !stderr.includes('Ready'); i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(stderr).toContain(`Ready`);
    expect(stderr).toContain(`http://127.0.0.1:${port}/`);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('hello from untainer\n');
    // the port is taken now
    const failed = await run(process.execPath, [cli, 'run', dir, '-p', `${port}:8080`]).catch(
      (e: { code: number; stderr: string }) => e,
    );
    expect(failed).toMatchObject({ code: 1 });
    expect((failed as { stderr: string }).stderr).toContain(`port ${port} on 127.0.0.1 is in use`);
    expect((failed as { stderr: string }).stderr).not.toContain('Booted VM');
  } finally {
    child.kill('SIGINT');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
