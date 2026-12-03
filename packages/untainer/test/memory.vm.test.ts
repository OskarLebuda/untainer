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
