import { createRuntime } from 'untainer';

const rt = await createRuntime({
  worker: true,
  memoryMiB: 256,
  images: ['gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844'],
});
const web = await rt.run('hello');
await web.ready();
document.body.textContent = await (await web.fetch('/')).text();
