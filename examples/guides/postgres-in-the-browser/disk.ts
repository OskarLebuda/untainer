import { createRuntime, diskVolume, loadImage } from 'untainer';

const image = await loadImage('/images/postgres-17-alpine/');
const rt = await createRuntime({ worker: true, images: [image], disk: { name: 'app-db' } });
const db = await rt.run(image, {
  env: { POSTGRES_PASSWORD: 'dev' },
  volumes: { '/var/lib/postgresql/data': diskVolume('pgdata') },
});
await db.ready({ timeout: 120_000 });
await db.exec('psql', ['-U', 'postgres', '-c', 'create table if not exists notes (body text)'], {
  user: 'postgres',
});
