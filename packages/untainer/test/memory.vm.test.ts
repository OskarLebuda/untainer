import { afterEach, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime } from '../src/node.ts';
import { helloImage } from './fixtures.ts';
import type { Image } from '../src/types/image.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

/**
 * The hello image without `profile.memoryMiB` (its build may have measured one).
 *
 * @returns The image.
 */
async function unmeasured(): Promise<Image> {
  const image = await helloImage();
  const { memoryMiB: _, ...profile } = image.manifest.profile ?? {};
  return { ...image, manifest: { ...image.manifest, profile } };
}

/**
 * The hello image with `profile.memoryMiB` set.
 *
 * @param memoryMiB - The memory it says it needs.
 * @returns The image.
 */
async function needing(memoryMiB: number): Promise<Image> {
  const image = await helloImage();
  return {
    ...image,
    manifest: { ...image.manifest, profile: { ...image.manifest.profile, memoryMiB } },
  };
}

test('a runtime boots with the memory its images say they need', async () => {
  rt = await createRuntime({ images: [await needing(192), await needing(128)] });
  expect(rt.vm.memoryMiB).toBe(320);
});

test('an image without profile.memoryMiB keeps the default of 1024 MiB', async () => {
  rt = await createRuntime({ images: [await needing(192), await unmeasured()] });
  expect(rt.vm.memoryMiB).toBe(1024);
});

test('memoryMiB given explicitly wins', async () => {
  rt = await createRuntime({ images: [await needing(192)], memoryMiB: 256 });
  expect(rt.vm.memoryMiB).toBe(256);
});

test('a container that runs the guest out of memory says so', async () => {
  rt = await createRuntime({ images: [await unmeasured()], memoryMiB: 96 });
  // a string that doubles until memory runs out
  const hog = { cmd: ['/bin/awk', 'BEGIN { s = "x"; while (1) s = s s }'], probe: 'tcp:1' };
  const waited = await rt.run('hello', { name: 'hog', ...hog });
  expect(await waited.wait()).toMatchObject({ exitCode: 137, oomKilled: true });
  expect((await waited.wait()).oomMessage).toMatch(/Out of memory: Killed process \d+ \(awk\)/);
  const probed = await rt.run('hello', { name: 'hog-again', ...hog });
  await expect(probed.ready({ timeout: 60_000 })).rejects.toThrow(
    expect.objectContaining({ code: 'ERR_OOM', message: expect.stringMatching(/96 MiB/) }),
  );
  // the VM is still usable
  expect((await rt.vm.exec('/bin/echo', ['ok'], { user: 'root' })).stdout.trim()).toBe('ok');
});

test('a container stopped with SIGKILL is not out of memory', async () => {
  rt = await createRuntime({ images: [await unmeasured()], memoryMiB: 96 });
  const c = await rt.run('hello', { name: 'sleeper', cmd: ['/bin/sleep', '1000'] });
  expect(await c.stop({ signal: 'KILL' })).not.toHaveProperty('oomKilled');
});
