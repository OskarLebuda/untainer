import { createRuntime, loadImage } from 'untainer';

const rt = await createRuntime({ worker: true, memoryMiB: 256 });
const image = await loadImage('/images/node-24-alpine/');
const app = await rt.run(image, {
  cmd: ['node', '-e', "require('http').createServer((q, s) => s.end('hi')).listen(3000)"],
  probe: 'http:3000/',
});
await app.ready();
console.log(await (await app.fetch('/', { port: 3000 })).text()); // hi
