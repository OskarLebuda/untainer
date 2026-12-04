// Two images over the same base, started one after the other in Node over HTTP with one chunk
// store, as a page with OPFS would: what each fetches of the base's layer and of its own.
//   node spikes/23-bases/shared.ts dist/node-24-alpine-based dist/postgres-17-alpine-based
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serveDirectory } from '../../packages/untainer/src/cli/serve.ts';
import { createChunkCache, createRuntime, dirStore, loadImage } from '../../packages/untainer/src/node.ts';

const dirs = process.argv.slice(2);
const server = await serveDirectory(resolve('.'), { port: 0, host: '127.0.0.1' });
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const store = dirStore(mkdtempSync(join(tmpdir(), 'untainer-bases-')));
const START: Record<string, { cmd?: string[]; env?: Record<string, string> }> = {
  node: { cmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"] },
  postgres: { env: { POSTGRES_PASSWORD: 'dev' } },
};
try {
  for (const dir of dirs) {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const [base] = manifest.layers;
    const baseIndex = JSON.parse(readFileSync(join(dir, 'layers', `${base.digest.slice(7)}.json`), 'utf8'));
    const baseFiles = new Set<string>([
      ...baseIndex.chunks.filter(Boolean).map((h: string) => `${h}.zst`),
      ...(base.boot?.parts ?? []).map((p: { hash: string }) => `${p.hash}.bin`),
    ]);
    const fetched = { base: 0, baseBytes: 0, own: 0, ownBytes: 0 };
    /**
     * fetch, counting what it gets of the base's layer and of the image's own.
     *
     * @param input - The URL.
     * @param init - Options.
     * @returns The response.
     */
    const counting = async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init);
      const name = String(input instanceof Request ? input.url : input).split('/').pop()!;
      if (/\.(zst|bin)$/.test(name)) {
        const bytes = Number(res.headers.get('content-length') ?? 0);
        if (baseFiles.has(name)) (fetched.base++, (fetched.baseBytes += bytes));
        else (fetched.own++, (fetched.ownBytes += bytes));
      }
      return res;
    };
    const cache = createChunkCache();
    const image = await loadImage(`${origin}/${dir}/`, { store, cache, fetch: counting as typeof fetch });
    const rt = await createRuntime({ images: [image] });
    const started = performance.now();
    const container = await rt.run(image, START[manifest.name] ?? {});
    await container.ready({ timeout: 300_000 });
    const readyMs = Math.round(performance.now() - started);
    await rt.shutdown({ timeout: 2000 });
    console.log(JSON.stringify({ dir, readyMs, fetched, stats: cache.stats }));
  }
} finally {
  server.close();
}
