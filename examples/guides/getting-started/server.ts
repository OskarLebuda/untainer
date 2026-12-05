import { createRuntime, loadImage } from 'untainer';

const rt = await createRuntime({ images: [await loadImage('./dist/node-24-alpine')] });

const app = await rt.run('node:24-alpine', {
  cmd: ['node', '-e', "require('http').createServer((q, s) => s.end('hello\\n')).listen(3000)"],
  probe: 'http:3000/',
});
await app.ready();

const res = await app.fetch('/', { port: 3000 });
console.log(await res.text()); // hello

await rt.shutdown();
