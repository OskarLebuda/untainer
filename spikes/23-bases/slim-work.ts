// What a slimmed image can do beyond the start it was slimmed for: node:24-alpine (slimmed for a
// Node HTTP server) serves a request whose handler uses zlib, crypto and fs, which its start did
// not; postgres:17-alpine (slimmed for its own start) answers a query.
//   node spikes/23-bases/slim-work.ts dist/node-24-alpine-slim dist/postgres-17-alpine-slim
import { createRuntime, loadImage } from '../../packages/untainer/src/node.ts';

// what nothing catches: printed with its stack, so that a stray error can be traced
for (const event of ['unhandledRejection', 'uncaughtException'] as const) {
  process.on(event, (error: unknown) => {
    console.log(`${event}: ${(error as Error)?.stack ?? String(error)}`);
    process.exitCode = 1;
  });
}

const SERVER = `require('http').createServer((q, s) => {
  const z = require('zlib').gzipSync('x'.repeat(1000)).length;
  const h = require('crypto').createHash('sha256').update('x').digest('hex').slice(0, 8);
  const f = require('fs').readdirSync('/usr/lib').length;
  s.end(JSON.stringify({ z, h, f }));
}).listen(3000)`;

for (const dir of process.argv.slice(2)) {
  const image = await loadImage(dir);
  const rt = await createRuntime({ images: [image] });
  try {
    if (image.manifest.name === 'node') {
      const c = await rt.run(image, { cmd: ['node', '-e', SERVER], probe: 'http:3000/' });
      await c.ready({ timeout: 120_000 });
      const res = await Promise.race([
        c.fetch('/', { port: 3000 }).then((r) => r.text()),
        new Promise((r) => setTimeout(() => r('no answer in 30 s'), 30_000)),
      ]);
      console.log(`${dir}: ${res}`);
    } else {
      const c = await rt.run(image, { env: { POSTGRES_PASSWORD: 'dev' } });
      await c.ready({ timeout: 120_000 });
      const r = await c.exec('psql', ['-U', 'postgres', '-tAc', 'select 40 + 2']);
      console.log(`${dir}: exit ${r.exitCode} stdout ${JSON.stringify(r.stdout.trim())} stderr ${JSON.stringify(r.stderr.trim().slice(0, 200))}`);
    }
  } catch (error) {
    console.log(`${dir}: ${(error as Error).message.slice(0, 300)}`);
  } finally {
    await rt.shutdown({ timeout: 2000 }).catch(() => {});
  }
}
