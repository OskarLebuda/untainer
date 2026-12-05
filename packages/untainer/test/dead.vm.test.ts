import { afterEach, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

// grows 1 MiB at a time until the kernel kills it
const GROW = 'BEGIN { s = "x"; for (i = 0; i < 20; i++) s = s s; while (1) a[n++] = s "" }';
// the guest's terminal server, stopped: no new command reaches the guest, as when it cannot fork
const STOP_TERMINAL_SERVER =
  'for p in $(pidof kwtty); do ' +
  "pp=$(awk '/^PPid/ { print $2 }' /proc/$p/status); " +
  '[ "$(cat /proc/$pp/comm)" = kwtty ] || kill -STOP $p; done';

/**
 * Stop the guest's terminal server and check what the user gets: the next command fails as
 * `code`, `wait()` of a running container ends with the same error, and every later call fails
 * at once, saying to create a new runtime.
 *
 * @param runtime - A runtime with the hello image.
 * @param code - `ERR_OOM` or `ERR_VM`.
 * @returns Nothing.
 */
async function silence(runtime: Runtime, code: string): Promise<void> {
  const sleeper = await runtime.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '1000'] });
  const waited = sleeper.wait();
  await runtime.vm.exec('/bin/sh', ['-c', STOP_TERMINAL_SERVER], { user: 'root' });
  const error = expect.objectContaining({
    code,
    message: expect.stringMatching(/create a new one/),
  });
  await expect(sleeper.exec('true')).rejects.toThrow(error);
  await expect(waited).rejects.toThrow(error);
  const started = Date.now();
  await expect(runtime.run('hello', { cmd: ['/bin/true'] })).rejects.toThrow(error);
  await expect(sleeper.exec('true')).rejects.toThrow(error);
  expect(Date.now() - started).toBeLessThan(1000);
}

test('a guest that stops answering right after running out of memory is ERR_OOM, and the runtime is done', async () => {
  rt = await createRuntime({ images: [await helloImage()], memoryMiB: 128, memoryGuard: false });
  const hog = await rt.run('hello', { name: 'hog', cmd: ['/bin/awk', GROW] });
  expect(await hog.wait()).toMatchObject({ exitCode: 137, oomKilled: true });
  await silence(rt, 'ERR_OOM');
}, 120_000);

test('a guest that stops answering for another reason is ERR_VM, and the runtime is done', async () => {
  rt = await createRuntime({ images: [await helloImage()], memoryMiB: 128, memoryGuard: false });
  await silence(rt, 'ERR_VM');
}, 120_000);

test('a guest whose heartbeat stops ends wait() with ERR_VM', async () => {
  rt = await createRuntime({ images: [await helloImage()], memoryMiB: 128 });
  const sleeper = await rt.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '1000'] });
  // the guard writes the heartbeat; stopped, it writes none
  await rt.vm.exec('/bin/sh', ['-c', 'kill -STOP $(pidof unc-helper)'], { user: 'root' });
  await expect(sleeper.wait()).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_VM', message: expect.stringMatching(/no heartbeat/) }),
  );
  await expect(rt.run('hello', { cmd: ['/bin/true'] })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_VM' }),
  );
}, 120_000);

test('with the VM in a worker too: a stopped heartbeat ends wait() with ERR_VM, and shutdown() returns', async () => {
  rt = await createRuntime({ images: [await helloImage()], memoryMiB: 128, worker: true });
  const sleeper = await rt.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '1000'] });
  await rt.vm.exec('/bin/sh', ['-c', 'kill -STOP $(pidof unc-helper)'], { user: 'root' });
  await expect(sleeper.wait()).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_VM', message: expect.stringMatching(/no heartbeat/) }),
  );
  const started = Date.now();
  await rt.shutdown({ timeout: 1000 });
  rt = undefined;
  expect(Date.now() - started).toBeLessThan(10_000);
}, 120_000);
