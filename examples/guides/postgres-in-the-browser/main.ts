import { createRuntime, loadImage } from 'untainer';

const image = await loadImage('/images/postgres-17-alpine/');
const rt = await createRuntime({ worker: true, images: [image] });
const db = await rt.run(image, { env: { POSTGRES_PASSWORD: 'dev' } });
await db.ready({ timeout: 120_000 });

const r = await db.exec('psql', ['-U', 'postgres', '-c', 'select version()'], { user: 'postgres' });
console.log(r.stdout);
