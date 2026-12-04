// Two images over the same base, started one after the other in Node over HTTP with one chunk
// store, as a page with OPFS would: what each fetches of the base's layer and of its own.
// LATENCY_MS delays every request by that much (a **simulated** network), and at most 6 requests
// run at once, as a browser does to one host over HTTP/1.1.
//   LATENCY_MS=40 node spikes/23-bases/shared.ts dist/node-24-alpine-based dist/postgres-17-alpine-based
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
const latency = Number(process.env.LATENCY_MS ?? 0);
let running = 0;
const waiting: Array<() => void> = [];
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
      if (running >= 6) await new Promise<void>((r) => waiting.push(r));
      running++;
      let res: Response;
      try {
        if (latency) await new Promise((r) => setTimeout(r, latency));
        // the whole body before the slot is free (a part is then used once it has all arrived)
        const r = await fetch(input, init);
        res = new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
      } finally {
        running--;
        waiting.shift()?.();
      }
      const name = String(input instanceof Request ? input.url : input).split('/').pop()!;
      if (/\.(zst|bin)$/.test(name)) {
        const bytes = (await res.clone().arrayBuffer()).byteLength;
        if (baseFiles.has(name)) (fetched.base++, (fetched.baseBytes += bytes));
        else (fetched.own++, (fetched.ownBytes += bytes));
      }
      return res;
    };
    const cache = createChunkCache();
    const loading = performance.now();
    try {
    const image = await loadImage(`${origin}/${dir}/`, { store, cache, fetch: counting as typeof fetch });
    const rt = await createRuntime({ images: [image] });
    const started = performance.now();
    const container = await rt.run(image, START[manifest.name] ?? {});
    await container.ready({ timeout: 300_000 });
    const readyMs = Math.round(performance.now() - started);
    const totalMs = Math.round(performance.now() - loading);
    await rt.shutdown({ timeout: 2000 });
    console.log(JSON.stringify({ dir, latency, totalMs, readyMs, fetched }));
    } catch (error) {
      // a start that fails leaves its error, with what it had fetched
      console.log(JSON.stringify({ dir, latency, error: (error as Error).message, fetched }));
    }
  }
} finally {
  server.close();
}
