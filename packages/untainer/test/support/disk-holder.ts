// Holds a runtime with a disk until it is killed: for the test that a disk whose process died
// opens again. Writes a note to the disk's volume `data`, flushes, prints `ready`, then waits.
//   node test/support/disk-holder.ts NAME
import { createRuntime, diskVolume } from '../../src/node.ts';
import { helloImage } from './images.ts';

const rt = await createRuntime({ images: [await helloImage()], disk: { name: process.argv[2]! } });
const c = await rt.run('hello', {
  cmd: ['/bin/sh', '-c', 'echo before-the-kill > /d/note'],
  volumes: { '/d': diskVolume('data') },
});
await c.wait();
await rt.vm.sync({ timeout: 5000 });
process.stdout.write('ready\n');
setInterval(() => {}, 1 << 30);
