// Every call into the guest ends: at its timeout, on its AbortSignal, or once the VM is gone.
import { afterEach, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

/**
 * How many `sleep` processes run in the guest.
 *
 * @param runtime - The runtime.
 * @returns Their number.
 */
async function sleeps(runtime: Runtime): Promise<number> {
  const r = await runtime.vm.exec('/bin/sh', ['-c', 'pidof sleep | wc -w'], { user: 'root' });
  return Number(r.stdout.trim());
}

test('exec() ends at its timeout with ERR_TIMEOUT, its command is killed, and the runtime goes on', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const c = await rt.run('hello', { name: 'c', cmd: ['/bin/sleep', '1000'] });
  const started = Date.now();
  await expect(c.exec('/bin/sleep', ['300'], { timeout: 1000 })).rejects.toThrow(
    // the error says how to change the timeout, or turn it off
    expect.objectContaining({
      code: 'ERR_TIMEOUT',
      message: expect.stringContaining('{ timeout: 0 }'),
    }),
  );
  expect(Date.now() - started).toBeLessThan(5000);
  expect(await c.exec('/bin/echo', ['ok'])).toMatchObject({ stdout: 'ok\n', exitCode: 0 });
  // the container's own sleep is left, the timed-out one is gone
  await expect.poll(() => sleeps(rt!), { timeout: 5000 }).toBe(1);
}, 60_000);

test('exec() and spawn() take an AbortSignal: the call rejects with its reason and the command is killed', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const c = await rt.run('hello', { name: 'c', cmd: ['/bin/sleep', '1000'] });
  const controller = new AbortController();
  const call = c.exec('/bin/sleep', ['300'], { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('enough')), 500);
  await expect(call).rejects.toThrow('enough');
  await expect(c.exec('/bin/true', [], { signal: AbortSignal.abort() })).rejects.toThrow();

  const spawned = new AbortController();
  const p = await c.spawn('/bin/sleep', ['300'], { signal: spawned.signal });
  void p.stdout.cancel();
  void p.stderr.cancel();
  spawned.abort();
  expect(await p.ended).toMatchObject({ exitCode: null, signal: 9 });
  await expect.poll(() => sleeps(rt!), { timeout: 5000 }).toBe(1);
}, 60_000);

test('an exec() the guest never answers ends at its timeout, not later', async () => {
  rt = await createRuntime({ images: [await helloImage()], memoryGuard: false });
  const c = await rt.run('hello', { name: 'c', cmd: ['/bin/sleep', '1000'] });
  // the guest's terminal server, stopped: no new command reaches the guest
  await rt.vm.exec(
    '/bin/sh',
    [
      '-c',
      'for p in $(pidof kwtty); do ' +
        "pp=$(awk '/^PPid/ { print $2 }' /proc/$p/status); " +
        '[ "$(cat /proc/$pp/comm)" = kwtty ] || kill -STOP $p; done',
    ],
    { user: 'root' },
  );
  const started = Date.now();
  await expect(c.exec('/bin/true', [], { timeout: 2000 })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_TIMEOUT' }),
  );
  expect(Date.now() - started).toBeLessThan(5000);
}, 60_000);

test('a call in flight when the VM is taken as gone ends with its error at once', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const c = await rt.run('hello', { name: 'c', cmd: ['/bin/sleep', '1000'] });
  // no limit of its own: only the VM's end can end it
  const inFlight = c.exec('/bin/sleep', ['1000'], { timeout: 0 });
  // the guard writes the heartbeat; stopped, it writes none, and after 30 s the VM is gone
  await rt.vm.exec('/bin/sh', ['-c', 'kill -STOP $(pidof unc-helper)'], { user: 'root' });
  await expect(inFlight).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_VM', message: expect.stringMatching(/no heartbeat/) }),
  );
}, 120_000);
