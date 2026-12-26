// `createRuntime({ kernel })`: a kernel other than the package's, in each form it can be given.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, test } from 'vite-plus/test';
import { createRuntime, type Runtime, type RuntimeOptions } from '../src/node.ts';
import { helloImage } from './fixtures.ts';
import { MARK, markedKernel } from './support/kernel.ts';

const dir = mkdtempSync(join(tmpdir(), 'untainer-kernel-'));
const path = join(dir, 'kernel.wasm');
let bytes: Uint8Array<ArrayBuffer>;
let rt: Runtime | undefined;

beforeAll(() => {
  bytes = markedKernel();
  writeFileSync(path, bytes);
});

afterEach(async () => {
  await rt?.shutdown({ timeout: 0 });
  rt = undefined;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Boot a runtime and read its kernel's banner from a container.
 *
 * @param options - The runtime's options.
 * @returns `/proc/version`.
 */
async function version(options: RuntimeOptions): Promise<string> {
  rt = await createRuntime({ images: [await helloImage()], ...options });
  const web = await rt.run('hello', { name: 'web' });
  return (await web.exec('cat', ['/proc/version'])).stdout;
}

test('without the option, the package’s kernel boots', async () => {
  expect(await version({})).not.toContain(MARK);
});

test.each<[string, () => RuntimeOptions]>([
  ['a path', () => ({ kernel: path })],
  ['a file: URL', () => ({ kernel: pathToFileURL(path) })],
  ['its bytes', () => ({ kernel: bytes })],
  ['a module', () => ({ kernel: new WebAssembly.Module(bytes) })],
  ['a path, on this thread', () => ({ kernel: path, worker: false })],
])('the kernel given as %s boots', async (_, options) => {
  expect(await version(options())).toContain(MARK);
});

test('a kernel that is not there, or is no kernel, is ERR_VM', async () => {
  await expect(createRuntime({ kernel: join(dir, 'missing.wasm') })).rejects.toMatchObject({
    code: 'ERR_VM',
  });
  await expect(createRuntime({ kernel: new Uint8Array(8) })).rejects.toMatchObject({
    code: 'ERR_VM',
  });
});
