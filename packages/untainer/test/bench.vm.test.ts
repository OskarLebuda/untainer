import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';
import { helloImageDir } from './support/images.ts';

const run = promisify(execFile);

test('bench --json reports a cold start from the source and a warm one from the store', async () => {
  const dir = await helloImageDir();
  const cli = new URL('../src/cli/index.ts', import.meta.url).pathname;
  const { stdout } = await run(process.execPath, [cli, 'bench', dir, '--json', '--runs', '1'], {
    timeout: 240_000,
  });
  const result = JSON.parse(stdout) as {
    image: string;
    runs: Array<{
      start: string;
      readyMs: number;
      memoryMiB: number;
      source: { chunks: number; bytes: number };
      boot: { chunks: number; bytes: number };
      store: { chunks: number; bytes: number };
      cache: { hits: number; decoded: number; decodeMs: number };
    }>;
  };
  expect(result.image).toBe(dir);
  expect(result.runs.map((r) => r.start)).toEqual(['cold', 'warm']);
  for (const r of result.runs) {
    expect(r).toMatchObject({
      readyMs: expect.any(Number),
      memoryMiB: expect.any(Number),
      source: { chunks: expect.any(Number), bytes: expect.any(Number) },
      boot: { chunks: expect.any(Number), bytes: expect.any(Number) },
      store: { chunks: expect.any(Number), bytes: expect.any(Number) },
      cache: {
        hits: expect.any(Number),
        decoded: expect.any(Number),
        decodeMs: expect.any(Number),
      },
    });
    expect(r.readyMs).toBeGreaterThan(0);
  }
  const [cold, warm] = result.runs;
  expect(cold!.source.chunks).toBeGreaterThan(0);
  expect(warm!.source).toEqual({ chunks: 0, bytes: 0 });
  expect(warm!.store.chunks).toBeGreaterThan(0);
});
