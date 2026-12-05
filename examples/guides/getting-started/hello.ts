import { createRuntime } from 'untainer';

const rt = await createRuntime({
  images: ['gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844'],
});
const web = await rt.run('hello');
await web.ready();
console.log(await (await web.fetch('/')).text()); // hello from untainer
await rt.shutdown();
