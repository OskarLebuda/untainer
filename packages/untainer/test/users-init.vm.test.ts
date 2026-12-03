import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { createRuntime, type RunOptions, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime;

beforeAll(async () => {
  rt = await createRuntime({ images: [helloImage()] });
});

afterAll(async () => {
  await rt?.shutdown({ timeout: 1000 });
});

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

/**
 * Start a container that only sleeps, so tests can exec into it. Its probe passes as soon as it
 * runs.
 *
 * @param name - Container name.
 * @param opts - More run options, merged over the defaults.
 * @returns The container.
 */
const sleeper = (name: string, opts: RunOptions = {}) =>
  rt.run('hello', { name, cmd: ['sleep', '60'], probe: 'exec:true', ...opts });

/**
 * Make a string usable in a container name.
 *
 * @param text - Any text.
 * @returns The text with every character outside a-z and 0-9 replaced by `-`.
 */
const slug = (text: string) => text.replace(/[^a-z0-9]/g, '-');

describe('init', () => {
  test('stop() ends a program without a SIGTERM handler at once', async () => {
    const c = await rt.run('hello', { name: 'fast-stop', ...httpd(8090) });
    await c.ready();
    const started = performance.now();
    expect(await c.stop({ timeout: 10_000 })).toEqual({ exitCode: 143, signal: null });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test('init: false makes the command PID 1, which ignores SIGTERM', async () => {
    const c = await rt.run('hello', { name: 'no-init', ...httpd(8091), init: false });
    await c.ready();
    expect((await c.exec('cat', ['/proc/1/comm'])).stdout).toBe('httpd\n');
    expect(await c.stop({ timeout: 500 })).toEqual({ exitCode: null, signal: 9 });
  });

  test('reaps orphans', async () => {
    // the subshell exits at once, so its sleep is re-parented to PID 1 and stays a zombie unless reaped
    /**
     * Start a container whose command leaves an orphan behind, and count the zombies it has
     * shortly after.
     *
     * @param init - Whether the container runs untainer's init.
     * @returns The number of zombie processes in the container.
     */
    const zombies = async (init: boolean) => {
      const c = await sleeper(`orphans-${init}`, {
        cmd: ['sh', '-c', '(sleep 0.2 &); exec sleep 60'],
        init,
      });
      await c.ready();
      await new Promise((resolve) => setTimeout(resolve, 800));
      const r = await c.exec('sh', ['-c', "grep -l '^State:.*Z' /proc/[0-9]*/status | wc -l"]);
      await c.stop({ timeout: 500 });
      return Number(r.stdout.trim());
    };
    expect(await zombies(true)).toBe(0);
    expect(await zombies(false)).toBe(1);
  });

  test('passes the exit code through', async () => {
    const c = await rt.run('hello', { name: 'exit-code', cmd: ['sh', '-c', 'exit 7'] });
    expect(await c.wait()).toEqual({ exitCode: 7, signal: null });
  });
});

describe('users', () => {
  /**
   * Start a container as `user` and report who its processes run as.
   *
   * @param user - The user option of `run()`, or undefined for the image's.
   * @param opts - More run options.
   * @returns `id` with `$HOME` as an exec sees them, and the uid of the main process.
   */
  const idOf = async (user: string | undefined, opts: RunOptions = {}) => {
    const c = await sleeper(
      `id-${slug(user ?? 'default')}-${slug(JSON.stringify(opts.env ?? {}))}`,
      {
        user,
        ...opts,
      },
    );
    await c.ready();
    const r = await c.exec('sh', ['-c', 'echo "$(id) home=$HOME"']);
    // the uid of the container's command itself, not only of exec
    const main = await c.exec('sh', ['-c', 'stat -c %u /proc/$(pidof sleep)'], { user: 'root' });
    await c.stop({ timeout: 500 });
    return { id: r.stdout.trim(), mainUid: main.stdout.trim() };
  };

  test.each([
    [undefined, 'uid=0(root) gid=0(root) groups=0(root) home=/root', '0'],
    ['app', 'uid=1000(app) gid=1000(app) groups=1000(app),2000(extra) home=/home/app', '1000'],
    ['1000', 'uid=1000(app) gid=1000(app) groups=1000(app),2000(extra) home=/home/app', '1000'],
    [
      'app:other',
      'uid=1000(app) gid=3000(other) groups=2000(extra),3000(other) home=/home/app',
      '1000',
    ],
    [
      '1000:3000',
      'uid=1000(app) gid=3000(other) groups=2000(extra),3000(other) home=/home/app',
      '1000',
    ],
    ['4242:4343', 'uid=4242 gid=4343 groups=4343 home=/', '4242'],
  ])('user %s', async (user, id, mainUid) => {
    expect(await idOf(user)).toEqual({ id, mainUid });
  });

  test("an image's own HOME wins over passwd", async () => {
    expect((await idOf('app', { env: { HOME: '/custom' } })).id).toMatch(/ home=\/custom$/);
  });

  test.each(['nobody-here', 'app:no-such-group'])(
    'unknown %s fails hard instead of running as root',
    async (user) => {
      const c = await rt.run('hello', { name: `bad-${slug(user)}`, user });
      const lines: string[] = [];
      for await (const line of c.logs()) lines.push(line);
      expect(await c.wait()).toEqual({ exitCode: 125, signal: null });
      expect(lines.join('\n')).toMatch(/unc-helper: (user|group) .* not found/);
    },
  );

  test("exec runs as the container's user, or another one", async () => {
    const c = await sleeper('exec-user', { user: 'app' });
    await c.ready();
    expect((await c.exec('id', ['-u'])).stdout).toBe('1000\n');
    expect((await c.exec('id', ['-u'], { user: 'root' })).stdout).toBe('0\n');
    expect((await c.exec('id', ['-u'], { user: 'nobody-here' })).exitCode).toBe(125);
    await c.stop({ timeout: 500 });
  });

  test('a working directory the image lacks belongs to the user', async () => {
    const c = await sleeper('workdir-owner', { user: 'app', workdir: '/data/app' });
    await c.ready();
    const r = await c.exec('sh', ['-c', 'pwd; touch file && stat -c %U .']);
    expect(r).toMatchObject({ stdout: '/data/app\napp\n', exitCode: 0 });
    await c.stop({ timeout: 500 });
  });
});

describe('privileges of files', () => {
  test('a file capability lets a non-root user bind a port below 1024; without it the bind fails', async () => {
    const c = await sleeper('caps', { user: 'app' });
    await c.ready();
    expect(await c.exec('probe-bind', ['bind', '80'])).toMatchObject({
      stdout: 'bound\n',
      exitCode: 0,
    });
    // the same program without the xattr: the kernel refuses
    expect(await c.exec('probe', ['bind', '81'])).toMatchObject({
      stdout: 'bind: Permission denied\n',
      exitCode: 1,
    });
    await c.stop({ timeout: 500 });
  });

  test('a setuid root file runs with euid 0 for a non-root user, also as the main command', async () => {
    const c = await sleeper('suid', { user: 'app' });
    await c.ready();
    expect((await c.exec('probe-suid', ['ids'])).stdout).toBe(
      'uid=1000 euid=0 gid=1000 egid=1000\n',
    );
    expect((await c.exec('probe', ['ids'])).stdout).toBe('uid=1000 euid=1000 gid=1000 egid=1000\n');
    await c.stop({ timeout: 500 });

    const main = await rt.run('hello', {
      name: 'suid-main',
      user: 'app',
      cmd: ['probe-suid', 'ids'],
    });
    const lines: string[] = [];
    for await (const line of main.logs()) lines.push(line);
    expect(lines).toEqual(['uid=1000 euid=0 gid=1000 egid=1000']);
  });

  test('nothing turns these off silently: no no_new_privs, no nosuid on the root', async () => {
    const c = await sleeper('no-nnp', { user: 'app' });
    await c.ready();
    expect((await c.exec('grep', ['NoNewPrivs', '/proc/self/status'])).stdout).toBe(
      'NoNewPrivs:\t0\n',
    );
    const main = await c.exec('sh', ['-c', 'grep NoNewPrivs /proc/$(pidof sleep)/status'], {
      user: 'root',
    });
    expect(main.stdout).toBe('NoNewPrivs:\t0\n');
    const root = (await c.exec('grep', [' / / ', '/proc/self/mountinfo'])).stdout;
    expect(root).toContain('overlay');
    expect(root).not.toMatch(/nosuid/);
    await c.stop({ timeout: 500 });
  });
});
