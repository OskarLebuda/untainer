import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createRuntime, isUntainerError, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime;

/**
 * Run options for a BusyBox httpd on its own port. Containers share the VM's network, so two
 * servers need two ports.
 *
 * @param port - The port to serve on.
 * @returns The command and an HTTP probe for that port.
 */
const httpd = (port: number) => ({
  cmd: ['/bin/httpd', '-f', '-v', '-p', String(port), '-h', '/www'],
  probe: `http:${port}/`,
});

beforeAll(async () => {
  rt = await createRuntime({ images: [helloImage()] });
});

afterAll(async () => {
  await rt?.shutdown({ timeout: 1000 });
});

/**
 * List the loop devices in the VM that still have a backing file, that is, that are in use.
 *
 * @returns The backing file of each device in use.
 */
async function busyLoops(): Promise<string[]> {
  const r = await rt.vm.exec(
    '/bin/sh',
    ['-c', 'cat /sys/block/loop*/loop/backing_file 2>/dev/null || true'],
    { user: 'root' },
  );
  return r.stdout.split('\n').filter(Boolean);
}

/**
 * Run a sh script as root in the VM itself, outside any container.
 *
 * @param script - Shell code.
 * @returns What it printed to stdout, trimmed.
 */
async function guest(script: string): Promise<string> {
  return (await rt.vm.exec('/bin/sh', ['-c', script], { user: 'root' })).stdout.trim();
}

describe('a container', () => {
  test('serves HTTP through container.fetch()', async () => {
    const web = await rt.run('hello', { name: 'web' });
    await web.ready({ timeout: 30_000 });
    const res = await web.fetch('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello from untainer\n');
    await web.stop({ timeout: 500 });
  });

  test("exec returns output and exit code in the container's namespaces", async () => {
    const c = await rt.run('hello', { name: 'exec' });
    await c.ready();
    const r = await c.exec('sh', [
      '-c',
      'echo out; echo err >&2; hostname; pwd; cat /proc/1/comm; exit 3',
    ]);
    // PID 1 is untainer's init; httpd runs as its child
    expect(r).toEqual({
      stdout: 'out\nexec\n/www\n.unc-helper\n',
      stderr: 'err\n',
      exitCode: 3,
      signal: null,
    });
    expect((await c.exec('pwd', [], { cwd: '/etc' })).stdout).toBe('/etc\n');
    expect((await c.exec('sh', ['-c', 'echo $GREETING'], { env: { GREETING: 'hi' } })).stdout).toBe(
      'hi\n',
    );
    expect((await c.exec('cat', [], { input: 'piped' })).stdout).toBe('piped');
    await c.stop({ timeout: 500 });
  });

  test('stop() ends it and releases its mounts while others keep theirs', async () => {
    const keep = await rt.run('hello', { name: 'keep', ...httpd(8081) });
    const gone = await rt.run('hello', { name: 'gone' });
    await Promise.all([keep.ready(), gone.ready()]);
    const status = await gone.stop({ timeout: 5000 });
    // init forwards SIGTERM to httpd, which dies of it: 128 + 15, well before the timeout
    expect(status).toEqual({ exitCode: 143, signal: null });
    expect(gone.state).toBe('exited');
    expect(await guest('ls /run/unc/c')).toBe('c' + keep.id.slice(1));
    expect(await busyLoops()).toHaveLength(1);
    await keep.stop({ timeout: 500 });
    expect(await busyLoops()).toEqual([]);
    expect(await guest('ls /run/unc/c /run/unc/layers')).toBe('/run/unc/c:\n\n/run/unc/layers:');
    // only /run/unc/bin and /run/unc/beat, the VM's own
    expect(await guest("mount | grep -c ' /run/unc/' || true")).toBe('2');
  });

  test('writes stay in the container; a second one sees a clean file system', async () => {
    const a = await rt.run('hello', { name: 'writer' });
    await a.ready();
    expect(
      (await a.exec('sh', ['-c', 'echo changed > /www/index.html; rm /etc/group; touch /new']))
        .exitCode,
    ).toBe(0);
    expect(await (await a.fetch('/')).text()).toBe('changed\n');
    const b = await rt.run('hello', { name: 'reader', ...httpd(8081) });
    await b.ready();
    expect(await (await b.fetch('/', { port: 8081 })).text()).toBe('hello from untainer\n');
    expect((await b.exec('sh', ['-c', 'test -e /etc/group && test ! -e /new'])).exitCode).toBe(0);
    await Promise.all([a.stop({ timeout: 500 }), b.stop({ timeout: 500 })]);
  });

  test('reaches another container by name', async () => {
    const server = await rt.run('hello', { name: 'server' });
    const client = await rt.run('hello', {
      name: 'client',
      cmd: ['sleep', '60'],
      probe: 'exec:true',
    });
    await Promise.all([server.ready(), client.ready()]);
    const r = await client.exec('wget', ['-qO-', 'http://server:8080/']);
    expect(r.stdout).toBe('hello from untainer\n');
    await Promise.all([server.stop({ timeout: 500 }), client.stop({ timeout: 500 })]);
  });

  test("logs() yields the container's output and ends when it exits", async () => {
    const c = await rt.run('hello', {
      name: 'talker',
      cmd: ['sh', '-c', 'echo one; echo two >&2; echo three'],
    });
    const lines: string[] = [];
    for await (const line of c.logs()) lines.push(line);
    expect(lines.toSorted()).toEqual(['one', 'three', 'two']);
    expect(await c.wait()).toEqual({ exitCode: 0, signal: null });
  });

  test('ready() fails fast when the container exits', async () => {
    const c = await rt.run('hello', { name: 'quitter', cmd: ['false'], probe: 'tcp:9999' });
    const error = await c.ready().catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_CONTAINER_EXITED')).toBe(true);
  });

  test('names are unique', async () => {
    const c = await rt.run('hello', { name: 'only' });
    const error = await rt.run('hello', { name: 'only' }).catch((e: unknown) => e);
    expect(isUntainerError(error, 'ERR_NAME_IN_USE')).toBe(true);
    await c.stop({ timeout: 500 });
  });
});
