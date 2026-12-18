import { createRuntime, loadImage, wispBackend } from 'untainer';

const image = await loadImage('/images/node-24-alpine/');
const rt = await createRuntime({
  images: [image],
  memoryMiB: 1024,
  net: wispBackend('ws://localhost:5001/'),
});
const app = await rt.run(image, { cmd: ['sleep', 'infinity'] });
await app.ready();

const install = await app.exec('sh', [
  '-c',
  'mkdir /app && cd /app && npm init -y > /dev/null && npm install is-odd && node -p "require(\'is-odd\')(3)"',
]);
console.log(install.stdout);

// a host the wisp server does not allow
const refused = await app.exec('wget', ['-qO-', '-T', '10', 'https://example.com/']);
console.log(`example.com: exit code ${refused.exitCode}`);
