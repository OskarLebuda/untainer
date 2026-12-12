// An image from an OCI layout archive (`oci-archive:FILE`): which image is found, and that its
// layers enter the cache checked. The archives are made here, laid out as `docker save` of
// Docker 29 lays them out (a nested index with the image's name, then the platforms).
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { archiveLayerTar, resolveArchive } from '../src/build/archive.ts';
import { writeTar } from '../src/build/tar.ts';
import type { TarEntryInput } from '../src/types/tar.ts';
import { fakeImage } from './support/fake-registry.ts';
import { layout } from './support/oci-archive.ts';
import type { FakeImageOptions } from './support/types.ts';

/**
 * A string as bytes.
 *
 * @param s - The string.
 * @returns Its UTF-8 bytes.
 */
function text(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

const layers: TarEntryInput[][] = [
  [{ name: 'etc/os-release', data: text('ID=test\n') }],
  [{ name: 'app/main.js', data: text('console.log(1)\n') }],
];

/**
 * Write an archive into a new directory.
 *
 * @param entries - Its entries.
 * @returns The archive's path and an empty cache directory.
 */
function write(entries: TarEntryInput[]): { path: string; cacheDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'untainer-archive-'));
  const path = join(dir, 'app.tar');
  writeFileSync(path, writeTar(entries));
  return { path, cacheDir: join(dir, 'cache') };
}

/**
 * An archive of one image.
 *
 * @param options - The image; default: the two layers, linux/arm64.
 * @param more - The name its index entry carries, whether it is flat, and a blob to damage.
 * @param more.name - The name.
 * @param more.flat - Without a nested index.
 * @param more.damage - Which blob to damage: a layer by its number.
 * @returns The image, the archive's path and an empty cache directory.
 */
function archive(
  options: Partial<FakeImageOptions> = {},
  more: { name?: string; flat?: boolean; damage?: number } = {},
) {
  const image = fakeImage({ layers, ...options });
  const damage = more.damage === undefined ? undefined : image.layers[more.damage]!.digest;
  return { image, ...write(layout([{ image, name: more.name, flat: more.flat }], damage)) };
}

const unsupported = expect.objectContaining({ code: 'ERR_UNSUPPORTED' });

test('finds the linux/arm64 image among platforms, with its name, and unpacks its layers', async () => {
  for (const compression of ['gzip', 'zstd', 'none'] as const) {
    const { image, path, cacheDir } = archive(
      { compression, platforms: ['linux/amd64', 'linux/arm64'], config: { Cmd: ['/app'] } },
      { name: 'docker.io/library/app:v1' },
    );
    const found = await resolveArchive(path);
    expect(found.ref).toBe('docker.io/library/app:v1');
    expect(found.config.config).toEqual({ Cmd: ['/app'] });
    expect(found.config.rootfs.diff_ids).toEqual(image.diffIds);
    expect(found.layers.map((l) => l.digest)).toEqual(image.layers.map((l) => l.digest));
    for (const [i, tar] of image.tars.entries()) {
      const cached = await archiveLayerTar(found, i, cacheDir);
      expect(createHash('sha256').update(readFileSync(cached)).digest('hex')).toBe(
        createHash('sha256').update(tar).digest('hex'),
      );
      // a second time it is there already
      expect(await archiveLayerTar(found, i, cacheDir)).toBe(cached);
    }
  }
});

test('an index without platforms: the config says what the image is', async () => {
  // as docker save writes from its classic image store (seen with Docker 27.5.1): the manifest
  // in index.json itself, no platform, layers as plain tars
  const one = archive({ compression: 'none' }, { flat: true });
  const found = await resolveArchive(one.path);
  expect(found.ref).toBeUndefined();
  expect(found.config.rootfs.diff_ids).toEqual(one.image.diffIds);
  expect(readFileSync(await archiveLayerTar(found, 1, one.cacheDir))).toEqual(
    Buffer.from(one.image.tars[1]!),
  );
  const other = archive({ platforms: ['linux/amd64'] }, { flat: true });
  await expect(resolveArchive(other.path)).rejects.toThrow(
    /no linux\/arm64 image \(it has: linux\/amd64\)/,
  );
});

test('no linux/arm64 image is ERR_UNSUPPORTED, with the platforms there are', async () => {
  const { path } = archive({ platforms: ['linux/amd64', 'linux/riscv64'] });
  const error = await resolveArchive(path).catch((e: unknown) => e);
  expect(error).toEqual(unsupported);
  expect((error as Error).message).toMatch(/it has: linux\/amd64, linux\/riscv64/);
});

test('two images in one archive are refused; the same image under two names is one', async () => {
  const a = fakeImage({ layers });
  const b = fakeImage({ layers: [layers[0]!] });
  const two = write(
    layout([
      { image: a, name: 'docker.io/library/a:1' },
      { image: b, name: 'docker.io/library/b:1' },
    ]),
  );
  await expect(resolveArchive(two.path)).rejects.toThrow(/holds 2 linux\/arm64 images/);
  const twice = write(
    layout([
      { image: a, name: 'docker.io/library/a:1' },
      { image: a, name: 'docker.io/library/a:2' },
    ]),
  );
  expect((await resolveArchive(twice.path)).ref).toBe('docker.io/library/a:1');
});

test('a file that is not an OCI layout archive is ERR_UNSUPPORTED', async () => {
  // docker save before Docker 25: manifest.json and no index.json
  const legacy = write([{ name: 'manifest.json', data: text('[]') }]);
  const error = await resolveArchive(legacy.path).catch((e: unknown) => e);
  expect(error).toEqual(unsupported);
  expect((error as Error).message).toMatch(/Docker 25 or newer/);
  const dir = mkdtempSync(join(tmpdir(), 'untainer-archive-'));
  writeFileSync(
    join(dir, 'not.tar'),
    text('not a tar archive, but long enough for a header'.repeat(20)),
  );
  await expect(resolveArchive(join(dir, 'not.tar'))).rejects.toEqual(unsupported);
});

test('a damaged layer blob and a wrong diff_id are ERR_DIGEST, and nothing enters the cache', async () => {
  const digest = expect.objectContaining({ code: 'ERR_DIGEST' });
  const damaged = archive({ compression: 'zstd' }, { damage: 1 });
  const found = await resolveArchive(damaged.path);
  await archiveLayerTar(found, 0, damaged.cacheDir);
  await expect(archiveLayerTar(found, 1, damaged.cacheDir)).rejects.toEqual(digest);
  const wrong = archive({ badDiffId: true });
  await expect(
    archiveLayerTar(await resolveArchive(wrong.path), 0, wrong.cacheDir),
  ).rejects.toEqual(digest);
});

test('a damaged manifest is ERR_DIGEST', async () => {
  const image = fakeImage({ layers });
  const { path } = write(layout([{ image }], image.indexDigest));
  await expect(resolveArchive(path)).rejects.toEqual(
    expect.objectContaining({ code: 'ERR_DIGEST' }),
  );
});
