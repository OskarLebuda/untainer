import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { Builder, DEFAULT_ROOT, rootAttributes } from '../src/build/builder.ts';
import { readTar, writeTar } from '../src/build/tar.ts';
import type { TarEntry } from '../src/types/tar.ts';
import { inspectImage } from './support/inspect.ts';
import { flattenLayers } from './support/oci-tree.ts';
import { capabilityXattr, syntheticLayers } from './support/synthetic.ts';

let builder: Builder;
const work = mkdtempSync(join(tmpdir(), 'untainer-build-'));

beforeAll(async () => {
  builder = await Builder.start({ cacheDir: join(homedir(), '.cache', 'untainer') });
});

afterAll(async () => {
  await builder?.close();
});

/**
 * Write layers as tar files in the work directory.
 *
 * @param layers - The layers' entries, bottom first.
 * @param name - A prefix for the file names.
 * @returns The tar paths, bottom first.
 */
function writeLayers(layers: ReturnType<typeof syntheticLayers>, name: string): string[] {
  return layers.map((layer, i) => {
    const path = join(work, `${name}-${i}.tar`);
    writeFileSync(path, writeTar(layer));
    return path;
  });
}

/**
 * Read tar files back as the reference sees them.
 *
 * @param paths - Tar files, bottom first.
 * @returns Their entries.
 */
async function readLayers(paths: string[]): Promise<TarEntry[][]> {
  const layers: TarEntry[][] = [];
  for (const path of paths) {
    const entries: TarEntry[] = [];
    /**
     * Yield the whole file as one chunk.
     *
     * @returns An async iterator over one chunk.
     * @yields The file's bytes.
     */
    async function* bytes(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(readFileSync(path));
    }
    for await (const e of readTar(bytes())) entries.push(e);
    layers.push(entries);
  }
  return layers;
}

/**
 * Hash a file.
 *
 * @param path - The file.
 * @returns Its SHA-256 as hex.
 */
function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('the builder', () => {
  test('keeps everything the layers describe: xattrs, hard links, devices, mtimes, root', async () => {
    const tars = writeLayers(syntheticLayers(), 'synthetic');
    const root = await rootAttributes(tars);
    expect(root).toEqual({ uid: 0, gid: 0, mode: 0o750, mtime: 1_600_000_000 });
    const out = join(work, 'synthetic.erofs');
    await builder.image(tars, root, out);

    const expected = flattenLayers(await readLayers(tars));
    const actual = await inspectImage(builder, out);
    expect(actual.overlayXattrs).toEqual([]);
    expect(actual.hardlinkGroups).toEqual(expected.hardlinkGroups);
    expect([...actual.tree.keys()]).toEqual([...expected.tree.keys()]);
    for (const [path, entry] of expected.tree) {
      expect({ path, ...actual.tree.get(path) }).toEqual({ path, ...entry });
    }
    // spelled out, so that a bug shared by the reference and the listing cannot hide it
    expect(actual.tree.get('/bin/bind')?.xattrs['security.capability']).toBe(
      Buffer.from(capabilityXattr(10)).toString('hex'),
    );
    expect(actual.tree.get('/bin/su')?.mode).toBe(0o4755);
  });

  test('gives the root Docker defaults when no layer has an entry for ./', async () => {
    const tars = writeLayers([[{ name: 'a', data: new Uint8Array([1]) }]], 'noroot');
    expect(await rootAttributes(tars)).toEqual(DEFAULT_ROOT);
    const out = join(work, 'noroot.erofs');
    await builder.image(tars, DEFAULT_ROOT, out);
    const { tree } = await inspectImage(builder, out);
    expect(tree.get('/')).toMatchObject({ type: 'dir', mode: 0o755, uid: 0, gid: 0, mtime: 0 });
  });

  test('is deterministic: the same layers give the same bytes', async () => {
    const tars = writeLayers(syntheticLayers(), 'again');
    const root = await rootAttributes(tars);
    await builder.image(tars, root, join(work, 'one.erofs'));
    await builder.image(tars, root, join(work, 'two.erofs'));
    expect(sha256(join(work, 'one.erofs'))).toBe(sha256(join(work, 'two.erofs')));
  });
});
