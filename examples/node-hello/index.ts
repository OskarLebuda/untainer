// A Node.js HTTP server from the official node:24-alpine image, running in an unkernel VM.
//
//   pnpm build && pnpm --filter example-node-hello start
//
// The first run builds the image into ~/.cache/untainer/images (pulls about 62 MB from Docker Hub).
import { createRuntime, unstable_loadImageDir } from 'untainer';
import { makeImage } from '../../scripts/make-image.ts';

const server = `
const http = require("node:http");
http.createServer((req, res) => res.end("hello from node " + process.version + " in untainer\\n")).listen(3000);
`;

const started = performance.now();
const { dir } = await makeImage('docker.io/library/node:24-alpine');
const rt = await createRuntime({ images: [unstable_loadImageDir(dir)] });

const app = await rt.run('node:24-alpine', {
  name: 'hello',
  cmd: ['node', '-e', server],
  probe: 'http:3000/',
});
await app.ready();
const res = await app.fetch('/', { port: 3000 });
process.stdout.write(await res.text());
console.log(
  `ready in ${Math.round(performance.now() - started)} ms (image build included on the first run)`,
);

await rt.shutdown({ timeout: 1000 });
