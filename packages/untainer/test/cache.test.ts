import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vite-plus/test';
import { cachedImages, prune, prunePlan } from '../src/cli/cache.ts';

/**
 * A cache directory with one valid image, one broken one, a tar, an old and a new download, and
 * a chunk store with one listed and one unlisted chunk.
 *
 * @returns The directory.
 */
function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'untainer-cache-'));
  /**
   * Write a file of the fixture, with its directories.
   *
   * @param path - Relative to the cache directory.
   * @param data - Its content.
   * @returns Nothing.
   */
  const write = (path: string, data = 'x') => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), data);
  };
  const hex = 'a'.repeat(64);
  write(
    'images/app/manifest.json',
    JSON.stringify({
      schema: 1,
      name: 'app',
      tag: 'v1',
      arch: 'aarch64',
      source: { type: 'oci', ref: 'docker.io/library/app:v1' },
      layers: [{ digest: `sha256:${hex}`, role: 'app', size: 4096 }],
      config: {
        entrypoint: [],
        cmd: ['/bin/true'],
        env: {},
        workdir: '/',
        user: '0:0',
        ports: [],
        volumes: [],
      },
      annotations: {},
    }),
  );
  write(`images/app/layers/${hex}.json`, '{"chunkSize":4096,"chunks":[]}');
  write('images/broken/layers/x.erofs');
  write('tars/sha256/1.tar', 'tar');
  write('tmp/old.part', 'old');
  write('tmp/new.part', 'new');
  const hour = Date.now() / 1000 - 2 * 3600;
  utimesSync(join(dir, 'tmp/old.part'), hour, hour);
  write(
    `chunks/in/index-${hex}`,
    JSON.stringify({ chunkSize: 4096, chunks: ['b'.repeat(64), null] }),
  );
  write(`chunks/bb/${'b'.repeat(64)}`, 'listed');
  write(`chunks/cc/${'c'.repeat(64)}`, 'unlisted');
  write('blobs/sha256/1', 'blob');
  return dir;
}

describe('the cache directory', () => {
  test('images lists valid and broken images', async () => {
    const images = await cachedImages(fixture());
    expect(images.map((i) => i.name ?? '(broken)').toSorted()).toEqual(['(broken)', 'app:v1']);
    expect(images.find((i) => i.name)?.source).toBe('docker.io/library/app:v1');
  });

  test('prune removes only what is unused or made again without the network', async () => {
    const dir = fixture();
    const plan = await prunePlan(dir);
    const paths = plan.map((i) => i.path.slice(dir.length + 1)).toSorted();
    expect(paths).toEqual(['chunks/cc/' + 'c'.repeat(64), 'images/broken', 'tars', 'tmp/old.part']);
    await prune(plan);
    expect(await prunePlan(dir)).toEqual([]);
    expect((await cachedImages(dir)).map((i) => i.name)).toEqual(['app:v1']);
  });

  test('prune --all removes everything that can be fetched or built again', async () => {
    const dir = fixture();
    const parts = (await prunePlan(dir, { all: true }))
      .map((i) => i.path.slice(dir.length + 1))
      .toSorted();
    expect(parts).toEqual(['blobs', 'chunks', 'images', 'tars', 'tmp']);
  });
});
