// --slim=chunks against a real image: node:24-alpine slimmed for one server script, then started
// with another. The container must say which file it could not read, not die with a bare SIGBUS.
// `pnpm test:e2e` (downloads node:24-alpine on a cold cache).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { build } from '../src/build/build.ts';
import { createRuntime, loadImage } from '../src/node.ts';
import { E2E_IMAGES } from './support/e2e-images.ts';

const out = mkdtempSync(join(tmpdir(), 'untainer-slim-e2e-'));

test(`${E2E_IMAGES.node} after --slim=chunks names the file another script needs`, async () => {
  const result = await build(E2E_IMAGES.node, {
    outDir: join(out, 'node-slim-chunks'),
    bases: [],
    probe: 'http:3000/',
    profileCmd: ['node', '-e', "require('http').createServer((q,s)=>s.end('ok')).listen(3000)"],
    slim: { mode: 'chunks' },
  });
  expect(result.slim?.removed).toBeGreaterThan(0);
  const rt = await createRuntime({ images: [await loadImage(result.dir)] });
  try {
    // a handler the profiled start never ran: other code of node's binary
    const other = `require('http').createServer((q, s) => s.end(require('zlib').gzipSync('x').length + require('crypto').randomUUID())).listen(3000)`;
    const app = await rt.run(result.dir, { cmd: ['node', '-e', other], probe: 'http:3000/' });
    const error = await app.ready({ timeout: 60_000 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'ERR_SLIM' });
    expect((error as Error).message).toMatch(
      /\/usr\/local\/bin\/node.*--keep \/usr\/local\/bin\/node/,
    );
    const status = await app.wait();
    expect(status.slimMissing).toContain('/usr/local/bin/node');
  } finally {
    await rt.shutdown({ timeout: 2000 });
  }
});
