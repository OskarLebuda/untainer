// A Node.js HTTP server from the official node:24-alpine image, running in an unkernel VM.
//
//   pnpm build && pnpm --filter example-node-hello start
//
// The first run builds the image into ./image (about 62 MB from Docker Hub, cached by digest).
import { existsSync } from 'node:fs';
import { createRuntime, loadImage } from 'untainer';
import { build } from 'untainer/build';

const server = `
const http = require('node:http');
http.createServer((req, res) => res.end('hello from node ' + process.version + ' in untainer\\n')).listen(3000);
`;

const started = performance.now();
const dir = new URL('./image', import.meta.url).pathname;
if (!existsSync(`${dir}/manifest.json`)) {
  const result = await build('node:24-alpine', { outDir: dir });
  console.log('built in', result.timings);
}
// the VM runs in a worker thread, so a busy guest never blocks this process's event loop
const rt = await createRuntime({ images: [loadImage(dir)], worker: true });

const app = await rt.run('node:24-alpine', {
  name: 'hello',
  cmd: ['node', '-e', server],
  probe: 'http:3000/',
});
await app.ready();
const res = await app.fetch('/', { port: 3000 });
process.stdout.write(await res.text());
console.log(
  `ready in ${Math.round(performance.now() - started)} ms (build included on the first run)`,
);

await rt.shutdown({ timeout: 1000 });
