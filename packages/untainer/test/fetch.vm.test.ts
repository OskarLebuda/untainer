// A chunk that cannot be fetched, for good: the container says which file it could not read, with
// the URL and the host's status, instead of dying with a bare SIGBUS.
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { serveDirectory } from '../src/cli/serve.ts';
import { createRuntime, dirStore, loadImage } from '../src/node.ts';
import { helloImageDir } from './support/images.ts';

test('a chunk that cannot be fetched is ERR_FETCH, naming the file, the URL and the status', async () => {
  const server = await serveDirectory(await helloImageDir(), { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const asked: string[] = [];
  /**
   * The image's host, which fails every single chunk with a 500 (the boot bundle still comes).
   *
   * @param input - The request's URL.
   * @param init - Its options.
   * @returns The response.
   */
  const failing = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/chunks/')) {
      asked.push(url);
      return new Response('broken', { status: 500 });
    }
    return fetch(input, init);
  }) as typeof fetch;
  const image = await loadImage(base, {
    fetch: failing,
    store: dirStore(mkdtempSync(join(tmpdir(), 'untainer-fetch-'))),
  });
  const rt = await createRuntime({ images: [image] });
  try {
    // the test program is not in the boot bundle: its chunk is fetched on its own, and fails
    const c = await rt.run('hello', { cmd: ['/bin/probe'], probe: 'tcp:1' });
    const error = await c.ready({ timeout: 60_000 }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toMatchObject({ code: 'ERR_FETCH' });
    expect(error!.message).toMatch(/could not read .*\/bin\/probe.*HTTP 500/);
    const status = await c.wait();
    expect(status.fetchFailed?.[0]).toMatchObject({
      status: 500,
      url: expect.stringContaining('/chunks/'),
      files: expect.arrayContaining(['/bin/probe']),
    });
    // three tries for each read of the chunk (the guest's kernel may ask for it again after the
    // error: seen on x86_64)
    const first = status.fetchFailed![0]!.url!;
    const tries = asked.filter((u) => u === first).length;
    expect(tries).toBeGreaterThanOrEqual(3);
    expect(tries % 3).toBe(0);
  } finally {
    await rt.shutdown();
    server.close();
  }
});
