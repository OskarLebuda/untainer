import { expect, test } from 'vite-plus/test';
import { parseCompose, shellWords } from '../src/cli/compose.ts';

test('shell words: quotes and backslashes, nothing expanded', () => {
  expect(shellWords(`node -e "console.log('a b')" 'x y' a\\ b $HOME ""`)).toEqual([
    'node',
    '-e',
    "console.log('a b')",
    'x y',
    'a b',
    '$HOME',
    '',
  ]);
});

test('the supported subset, in its short and long forms', () => {
  const project = parseCompose(
    `
name: shop
services:
  api:
    image: ./images/api
    command: node server.js --port 3000
    environment:
      DATABASE_URL: postgres://db/app
      PORT: 3000
      FROM_HOST:
    ports: ['3000:3000', '127.0.0.1:9229:9229', 4000, { target: 5000, published: 5001 }]
    volumes: ['./src:/app/src:ro', 'cache:/cache', '/scratch']
    depends_on: [db]
  db:
    image: postgres:17-alpine
    environment: [POSTGRES_HOST_AUTH_METHOD=trust, FROM_HOST]
    volumes:
      - { type: volume, source: pgdata, target: /var/lib/postgresql/data }
      - { type: tmpfs, target: /run/postgresql }
    command: [postgres, -c, fsync=off]
volumes:
  pgdata:
  cache: {}
`,
    '/home/me/shop',
    { FROM_HOST: 'h' },
  );
  expect(project.name).toBe('shop');
  expect(project.volumes).toEqual(['pgdata', 'cache']);
  expect(project.ignored).toEqual([]);
  expect(project.services.api).toEqual({
    image: './images/api',
    command: ['node', 'server.js', '--port', '3000'],
    env: { DATABASE_URL: 'postgres://db/app', PORT: '3000', FROM_HOST: 'h' },
    ports: [3000, 9229, 4000, 5000],
    publish: [
      { host: 3000, container: 3000 },
      { host: 9229, container: 9229 },
      { host: 5001, container: 5000 },
    ],
    volumes: [
      { type: 'bind', source: '/home/me/shop/src', target: '/app/src', readOnly: true },
      { type: 'volume', name: 'cache', target: '/cache', readOnly: false },
      { type: 'tmpfs', target: '/scratch' },
    ],
    dependsOn: ['db'],
  });
  expect(project.services.db).toMatchObject({
    env: { POSTGRES_HOST_AUTH_METHOD: 'trust', FROM_HOST: 'h' },
    command: ['postgres', '-c', 'fsync=off'],
    volumes: [
      { type: 'volume', name: 'pgdata', target: '/var/lib/postgresql/data', readOnly: false },
      { type: 'tmpfs', target: '/run/postgresql' },
    ],
  });
});

test('keys untainer does not read are listed by path; the name defaults to the directory', () => {
  const project = parseCompose(
    `
version: '3.9'
x-common: &c { restart: always }
services:
  web:
    image: nginx
    restart: always
    healthcheck: { test: [CMD, true] }
    ports: ['53:53/udp', '8000-8002:8000-8002']
    depends_on:
      db: { condition: service_completed_successfully }
  db: { image: postgres, build: . }
networks: { back: {} }
volumes:
  data: { driver: local }
`,
    '/srv/my-app',
  );
  expect(project.name).toBe('my-app');
  expect(project.ignored).toEqual([
    'networks',
    'volumes.data.driver',
    'services.web.restart',
    'services.web.healthcheck',
    'services.web.depends_on.db.condition',
    'services.web.ports[0]',
    'services.web.ports[1]',
    'services.db.build',
  ]);
  expect(project.services.web!.dependsOn).toEqual(['db']);
});

/**
 * A function reading a compose file from `/x`, for `toThrow`.
 *
 * @param text - The file.
 * @returns The function.
 */
function bad(text: string): () => unknown {
  return () => parseCompose(text, '/x');
}

test('what cannot be read is ERR_UNSUPPORTED, saying where', () => {
  expect(bad('foo: 1')).toThrow(/services is missing/);
  expect(bad('services: { a: { build: . } }')).toThrow(/services\.a\.image is missing/);
  expect(bad('services: { a: { image: x, depends_on: [b] } }')).toThrow(
    /names b, which is not a service/,
  );
  expect(bad("services: { a: { image: x, volumes: ['data:/d'] } }")).toThrow(/does not declare/);
  expect(bad("services: { a: { image: x, volumes: ['./d:rel'] } }")).toThrow(/not absolute/);
  expect(bad("services: { a: { image: x, ports: ['http'] } }")).toThrow(/is not a port/);
});
