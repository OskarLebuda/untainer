// A profile under load: postgres:17-alpine profiled with a script of queries needs more memory, and
// with queries that reach more of the image a larger boot bundle, than with its tcp probe alone.
// `pnpm test:e2e`.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { build } from '../src/build/build.ts';
import type { BuildResult } from '../src/types/build.ts';
import { E2E_IMAGES } from './support/e2e-images.ts';

const out = mkdtempSync(join(tmpdir(), 'untainer-profile-e2e-'));
const QUERIES =
  "psql -v ON_ERROR_STOP=1 -U postgres -c 'create table t as select g, md5(g::text) as h from generate_series(1, 200000) g' " +
  "-c 'create index on t (h)' -c 'select count(*) from t where g % 7 = 0' -c 'select h from t order by h limit 5'";
// queries that reach parts of the image the start does not: an extension's library, pg_dump
const QUERIES_WIDER =
  `${QUERIES} && psql -v ON_ERROR_STOP=1 -U postgres -c 'create extension pgcrypto' ` +
  "-c \"select encode(digest('x', 'sha256'), 'hex')\" && pg_dump -U postgres -t t > /dev/null";

/**
 * The bytes of an image's own boot bundle.
 *
 * @param result - A build's result.
 * @returns The sum of its parts.
 */
const bootBytes = (result: BuildResult) =>
  result.manifest.layers.at(-1)!.boot!.parts.reduce((n, p) => n + p.size, 0);

test(`${E2E_IMAGES.postgres} profiled with queries: more memory; reaching more of the image: a larger bundle`, async () => {
  const options = { bases: [], probe: 'tcp:5432', profileEnv: { POSTGRES_PASSWORD: 'dev' } };
  const tcp = await build(E2E_IMAGES.postgres, { ...options, outDir: join(out, 'tcp') });
  const queries = await build(E2E_IMAGES.postgres, {
    ...options,
    outDir: join(out, 'queries'),
    profileScript: QUERIES,
  });
  const wider = await build(E2E_IMAGES.postgres, {
    ...options,
    outDir: join(out, 'wider'),
    profileScript: QUERIES_WIDER,
  });
  /**
   * What a build recorded of its start.
   *
   * @param r - The build's result.
   * @returns Its memory and the bytes of its boot bundle.
   */
  const summary = (r: BuildResult) => ({
    memoryMiB: r.manifest.profile?.memoryMiB,
    bootBytes: bootBytes(r),
  });
  console.log(
    JSON.stringify({ tcp: summary(tcp), queries: summary(queries), wider: summary(wider) }),
  );
  // plain SQL takes memory, but reads nothing of the image the entrypoint's start did not (it
  // runs psql itself): the bundle is the same
  expect(queries.manifest.profile!.memoryMiB!).toBeGreaterThan(tcp.manifest.profile!.memoryMiB!);
  expect(wider.manifest.profile!.memoryMiB!).toBeGreaterThan(tcp.manifest.profile!.memoryMiB!);
  expect(bootBytes(wider)).toBeGreaterThan(bootBytes(tcp));
});
