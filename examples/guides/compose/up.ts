import { createRuntime, hostVolume, loadImage } from 'untainer';

const rt = await createRuntime({
  images: [await loadImage('./dist/postgres-17-alpine'), await loadImage('./dist/node-24-alpine')],
});
const { api } = await rt.up({
  db: { image: 'postgres', env: { POSTGRES_HOST_AUTH_METHOD: 'trust' } },
  api: {
    image: 'node',
    cmd: ['node', '/app/server.mjs'],
    env: { PGHOST: 'db' },
    volumes: { '/app': hostVolume('./api', { readOnly: true }) },
    dependsOn: ['db'],
  },
});
await api.ready({ probe: 'http:3000/' });
console.log(await (await api.fetch('/', { port: 3000 })).json()); // { postgres: 'PostgreSQL 17...
await rt.shutdown();
