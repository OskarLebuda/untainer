import { createRuntime } from 'untainer';

const rt = await createRuntime({
  images: ['gh:OskarLebuda/untainer-images/node-24-alpine#node-24-alpine-35fb96518a92'],
});
const app = await rt.run('node', { cmd: ['sleep', '60'] });
console.log((await app.exec('node', ['--version'])).stdout); // v24...
await rt.shutdown();
