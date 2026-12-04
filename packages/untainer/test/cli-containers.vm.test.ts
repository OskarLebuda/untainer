import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { helloImageDir } from './support/images.ts';

const cli = new URL('../src/cli/index.ts', import.meta.url).pathname;

/**
 * Run the CLI to its end, with a cache directory of the test's own.
 *
 * @param cache - The `XDG_CACHE_HOME`.
 * @param args - Its arguments.
 * @returns Its exit code, stdout and stderr.
 */
function untainer(
  cache: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...process.env, XDG_CACHE_HOME: cache, NO_COLOR: '1' } },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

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

/**
 * Ask a URL until it answers, for a server that is starting.
 *
 * @param url - The URL.
 * @returns The body of the first answer.
 * @throws {Error} When it does not answer within 60 s.
 */
async function get(url: string): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      return await (await fetch(url)).text();
    } catch (error) {
      if (i > 300) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

test('run -d leaves a container running; ps, logs and stop find it by name', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'untainer-detached-'));
  const dir = await helloImageDir();
  const port = await freePort();
  const started = await untainer(cache, 'run', '-d', '--name', 'web', '-p', `${port}:8080`, dir);
  expect(started).toMatchObject({ code: 0, stdout: 'web\n' });
  try {
    expect(await get(`http://127.0.0.1:${port}/`)).toBe('hello from untainer\n');
    const ps = await untainer(cache, 'ps');
    expect(ps.stdout).toMatch(
      new RegExp(`web .*(running|ready).*http://127.0.0.1:${port}/ → 8080`),
    );
    // the name is taken while it runs
    const again = await untainer(cache, 'run', '-d', '--name', 'web', dir);
    expect(again).toMatchObject({ code: 1, stderr: expect.stringContaining('web runs already') });
    expect((await untainer(cache, 'logs', 'web')).stdout).toContain('web is running');
  } finally {
    expect(await untainer(cache, 'stop', 'web')).toMatchObject({ code: 0, stdout: 'web\n' });
  }
  await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  expect((await untainer(cache, 'ps')).stdout).not.toContain('web');
  expect((await untainer(cache, 'ps', '-a')).stdout).toMatch(/web .*exited \(\d+\)/);
  // logs of an exited container stay; the background process said how it stopped
  expect((await untainer(cache, 'logs', 'web')).stdout).toContain('stopping web');
});

test('run -d of a container that cannot start prints why, with its exit code', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'untainer-detached-'));
  const failed = await untainer(
    cache,
    'run',
    '-d',
    '--name',
    'bad',
    '--memory',
    '0',
    await helloImageDir(),
  );
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain('--memory must be a positive number');
  const [state] = JSON.parse((await untainer(cache, 'ps', '-a', '--json')).stdout) as Array<{
    name: string;
    phase: string;
    exitCode: number;
  }>;
  expect(state).toMatchObject({ name: 'bad', phase: 'exited', exitCode: 1 });
});

test('up starts the services of a compose file in their order, and Ctrl-C stops them', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'untainer-up-'));
  const project = mkdtempSync(join(tmpdir(), 'untainer-compose-'));
  const port = await freePort();
  writeFileSync(
    join(project, 'compose.yaml'),
    `services:
  app:
    image: ${await helloImageDir()}
    depends_on: [db]
    restart: always
    # copies db's page at its start, by db's name, and serves the copy
    command: ["/bin/sh", "-c", "mkdir -p /tmp/www && wget -q -O /tmp/www/index.html http://db:8080/ && echo copied && exec /bin/httpd -f -p 8081 -h /tmp/www"]
    ports: ["${port}:8081"]
  db:
    image: ${await helloImageDir()}
`,
  );
  const child = spawn(process.execPath, [cli, 'up', '-f', join(project, 'compose.yaml')], {
    env: { ...process.env, XDG_CACHE_HOME: cache, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d));
  child.stderr.on('data', (d: Buffer) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    for (let i = 0; i < 600 && !stderr.includes('are ready'); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(stderr).toContain('services.app.restart is not supported, and ignored');
    expect(stderr).toContain(`2 services are ready · http://127.0.0.1:${port}/ → 8081`);
    expect(await get(`http://127.0.0.1:${port}/`)).toBe('hello from untainer\n');
    // app has no probe (its command is not the image's): its output may come after "ready"
    for (let i = 0; i < 100 && !/^app +\| copied$/m.test(stdout); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(stdout).toMatch(/^app +\| copied$/m);
  } finally {
    child.kill('SIGINT');
  }
  expect(await exited).toBe(130);
});
