import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { build, buildFromLayers } from '../src/build/build.ts';
import { Builder, DEFAULT_ROOT, rootAttributes } from '../src/build/builder.ts';
import { readErofs } from '../src/build/erofs.ts';
import { LAYOUT_CHUNK_SIZE, layoutByReads, writeSuperChecksum } from '../src/build/layout.ts';
import { rebaseEntries } from '../src/build/rebase.ts';
import { readTar, writeTar } from '../src/build/tar.ts';
import type { BuildProfile } from '../src/types/build.ts';
import type { TarEntry } from '../src/types/tar.ts';
import { createRuntime, loadImage } from '../src/node.ts';
import { fakeImage } from './support/fake-registry.ts';
import { HELLO_CONFIG, helloLayer } from './support/images.ts';
import { inspectImage } from './support/inspect.ts';
import { layout } from './support/oci-archive.ts';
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

/**
 * Bytes that do not repeat, so that mkfs.erofs shares no chunk between files.
 *
 * @param seed - Makes them differ between files.
 * @param length - How many.
 * @returns The bytes.
 */
function noise(seed: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed * 2654435761;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

describe('the layout by reads', () => {
  test('reads a flat and a chunk-based image as the kernel sees them', async () => {
    const tars = writeLayers(syntheticLayers(), 'reader');
    const root = await rootAttributes(tars);
    for (const [name, chunkSize] of [
      ['flat', undefined],
      ['chunked', LAYOUT_CHUNK_SIZE],
    ] as const) {
      const out = join(work, `reader-${name}.erofs`);
      await builder.image(tars, root, out, chunkSize);
      const { tree } = await inspectImage(builder, out);
      const image = readErofs(new Uint8Array(readFileSync(out)));
      const read = new Map(
        image.entries.map((e) => [
          `/${e.path}`.replace(/^\/\.?$/, '/'),
          {
            type: e.type,
            mode: e.mode,
            uid: e.uid,
            gid: e.gid,
            mtime: e.mtime,
            size: e.type === 'file' ? e.size : null,
            md5: e.type === 'file' ? createHash('md5').update(image.data(e)).digest('hex') : null,
            link: e.linkname ?? null,
            dev: e.devmajor === undefined ? null : `${e.devmajor}:${e.devminor}`,
            xattrs: Object.fromEntries(
              Object.entries(e.xattrs).map(([k, v]) => [k, Buffer.from(v).toString('hex')]),
            ),
          },
        ]),
      );
      expect([...read.keys()].sort()).toEqual([...tree.keys()].sort());
      for (const [path, entry] of tree) {
        expect({ path, ...read.get(path) }).toEqual({ path, ...entry });
      }
    }
  });

  test('moves the blocks a start read to the front and keeps the tree', async () => {
    const layers = syntheticLayers();
    layers.push([
      { name: 'big/a', data: noise(1, 40_000) },
      { name: 'big/b', data: noise(2, 40_000) },
      { name: 'big/c', data: noise(3, 40_000) },
    ]);
    const tars = writeLayers(layers, 'layout');
    const out = join(work, 'layout.erofs');
    await builder.image(tars, await rootAttributes(tars), out, LAYOUT_CHUNK_SIZE);
    const before = readErofs(new Uint8Array(readFileSync(out)));
    const c = before.entries.find((e) => e.path === 'big/c')!;
    // a start that read the last file and the first block of the first
    const a = before.entries.find((e) => e.path === 'big/a')!;
    const reads = [...c.chunks!.addresses, a.chunks!.addresses[0]!];
    const laid = layoutByReads(new Uint8Array(readFileSync(out)), reads);
    const laidPath = join(work, 'layout-laid.erofs');
    writeFileSync(laidPath, laid.image);

    const after = readErofs(laid.image);
    /**
     * The block addresses of a file in the laid-out image.
     *
     * @param path - The file.
     * @returns One address per chunk.
     */
    const blocks = (path: string) => after.entries.find((e) => e.path === path)!.chunks!.addresses;
    // the read blocks fill the front of the data area, in their old order (a's before c's)
    const front = [...blocks('big/a').slice(0, 1), ...blocks('big/c')].sort((x, y) => x - y);
    expect(front[0]).toBe(laid.dataStart);
    expect(front.at(-1)! - front[0]! + 1).toBe(laid.readDataBlocks);
    expect(laid.readDataBlocks).toBe(Math.ceil(40_000 / 4096) + 1);
    expect(laid.image.length).toBe(readFileSync(out).length);
    // the same file system, as the kernel sees it
    expect((await inspectImage(builder, laidPath)).tree).toEqual(
      (await inspectImage(builder, out)).tree,
    );
  });
});

describe('the checks after the layout', () => {
  test('fsck.erofs and the tree hash pass a laid-out image and catch a broken one', async () => {
    const layers = syntheticLayers();
    layers.push([{ name: 'big/a', data: noise(7, 40_000) }]);
    const tars = writeLayers(layers, 'fsck');
    const out = join(work, 'fsck.erofs');
    await builder.image(tars, await rootAttributes(tars), out, LAYOUT_CHUNK_SIZE);
    const image = new Uint8Array(readFileSync(out));
    const a = readErofs(image).entries.find((e) => e.path === 'big/a')!;
    const laid = layoutByReads(image, a.chunks!.addresses).image;
    const good = join(work, 'fsck-good.erofs');
    writeFileSync(good, laid);
    await builder.check(good);
    expect(await builder.treeDigest(good)).toBe(await builder.treeDigest(out));
    // an index entry that points past the end of the image: fsck.erofs lets it through, the
    // kernel cannot read the file
    const badIndex = laid.slice();
    new DataView(badIndex.buffer).setUint32(a.chunks!.addressAt[0]!, 0x7fffffff, true);
    writeFileSync(join(work, 'fsck-index.erofs'), badIndex);
    await builder.check(join(work, 'fsck-index.erofs'));
    await expect(builder.treeDigest(join(work, 'fsck-index.erofs'))).rejects.toMatchObject({
      code: 'ERR_VM',
    });
    // an index entry that points at another block of the image, with a checksum that matches
    // again: fsck.erofs lets it through, the tree is not the same
    const swapped = laid.slice();
    const view = new DataView(swapped.buffer);
    view.setUint32(a.chunks!.addressAt[0]!, view.getUint32(a.chunks!.addressAt[1]!, true), true);
    writeSuperChecksum(view, 4096);
    writeFileSync(join(work, 'fsck-swapped.erofs'), swapped);
    await builder.check(join(work, 'fsck-swapped.erofs'));
    expect(await builder.treeDigest(join(work, 'fsck-swapped.erofs'))).not.toBe(
      await builder.treeDigest(good),
    );
    // a superblock whose checksum no longer matches: fsck.erofs (1.9.1, --extract) lets it
    // through too, the kernel refuses to mount it
    const badSum = laid.slice();
    badSum[1024 + 4] = badSum[1024 + 4]! ^ 0xff;
    writeFileSync(join(work, 'fsck-sum.erofs'), badSum);
    await builder.check(join(work, 'fsck-sum.erofs'));
    await expect(builder.treeDigest(join(work, 'fsck-sum.erofs'))).rejects.toThrow(/Bad message/);
  });
});

describe('an image from an archive', () => {
  test('oci-archive: builds what docker save wrote, and the image runs', async () => {
    const cacheDir = join(work, 'archive-cache');
    const image = fakeImage({
      layers: [await helloLayer(join(homedir(), '.cache', 'untainer'))],
      config: HELLO_CONFIG,
      platforms: ['linux/amd64', 'linux/arm64'],
    });
    const archive = join(work, 'hello.tar');
    writeFileSync(archive, writeTar(layout([{ image, name: 'docker.io/library/hello:v1' }])));
    const result = await build(`oci-archive:${archive}`, {
      outDir: join(work, 'from-archive'),
      cacheDir,
      builder,
    });
    expect(result.manifest).toMatchObject({
      name: 'hello',
      tag: 'v1',
      source: { type: 'oci-archive', ref: 'docker.io/library/hello:v1', layers: image.diffIds },
    });
    const rt = await createRuntime({ images: [await loadImage(result.dir)] });
    try {
      const web = await rt.run('hello');
      await web.ready({ timeout: 60_000 });
      expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
    } finally {
      await rt.shutdown({ timeout: 1000 });
    }
  });
});

describe('an image over a base', () => {
  test('is the whole image once laid over the base, with only what it adds', async () => {
    // the base: the bottom layer; the image: every layer, with deletions, replacements and
    // opaque directories over that bottom layer
    const layers = syntheticLayers();
    const baseTars = writeLayers(layers.slice(0, 1), 'base');
    const tars = writeLayers(layers, 'over');
    const basePath = join(work, 'base.erofs');
    await builder.image(baseTars, await rootAttributes(baseTars), basePath);
    const whole = join(work, 'over-whole.erofs');
    await builder.image(tars, await rootAttributes(tars), whole);

    const base = readErofs(new Uint8Array(readFileSync(basePath)));
    const entries = rebaseEntries(base, readErofs(new Uint8Array(readFileSync(whole))));
    const tar = join(work, 'over-layer.tar');
    writeFileSync(tar, writeTar(entries));
    const layer = join(work, 'over-layer.erofs');
    await builder.layer(tar, layer, LAYOUT_CHUNK_SIZE);

    const merged = await inspectImage(builder, layer, basePath);
    const expected = await inspectImage(builder, whole);
    expect([...merged.tree.keys()]).toEqual([...expected.tree.keys()]);
    for (const [path, entry] of expected.tree) {
      expect({ path, ...merged.tree.get(path) }).toEqual({ path, ...entry });
    }
    expect(merged.hardlinkGroups).toEqual(expected.hardlinkGroups);
    // only what differs went into the layer: no file of the base that the image keeps as it is
    const kept = base.entries.filter(
      (e) => e.type === 'file' && expected.tree.get(`/${e.path}`)?.md5 !== undefined,
    );
    const names = new Set(entries.map((e) => e.name));
    for (const e of kept) {
      const now = expected.tree.get(`/${e.path}`)!;
      const same =
        now.md5 === createHash('md5').update(base.data(e)).digest('hex') &&
        now.mtime === e.mtime &&
        now.mode === e.mode;
      if (same) expect(names.has(e.path)).toBe(false);
    }
  });
});

describe('--slim', () => {
  /**
   * Build the hello image slimmed.
   *
   * @param name - Its directory's name in the work directory.
   * @param slim - What to keep.
   * @returns The build's result.
   */
  async function slimHello(
    name: string,
    slim: { mode?: 'files' | 'chunks'; keep?: string[]; trace?: boolean },
  ) {
    const tar = join(work, `${name}.tar`);
    writeFileSync(tar, writeTar(await helloLayer(join(homedir(), '.cache', 'untainer'))));
    return buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      { outDir: join(work, name), builder, probe: 'http:8080/', slim },
    );
  }

  test('removes what the start does not read; the image starts, other files are ERR_SLIM', async () => {
    const result = await slimHello('slim', { mode: 'chunks' });
    const removed = result.manifest.layers[0]!.removed ?? [];
    expect(removed.length).toBeGreaterThan(0);
    expect(result.slim).toMatchObject({ removed: removed.length });
    const rt = await createRuntime({ images: [await loadImage(result.dir)] });
    try {
      const c = await rt.run('hello');
      await c.ready();
      expect(await (await c.fetch('/')).text()).toBe('hello from untainer\n');
      // the test program is never read by the start: its content is gone, its entry is not
      const r = await c.exec('sh', [
        '-c',
        'ls -l /bin/probe >/dev/null && cat /bin/probe >/dev/null',
      ]);
      expect(r.exitCode).not.toBe(0);
    } finally {
      await rt.shutdown();
    }
  });

  test('a container that reads what slim removed is told which file it was', async () => {
    const result = await slimHello('slim-told', { mode: 'chunks' });
    const rt = await createRuntime({ images: [await loadImage(result.dir)] });
    try {
      // the test program is never read by the start, so slim removed it
      const c = await rt.run('hello', { cmd: ['/bin/probe'], probe: 'tcp:1' });
      await expect(c.ready({ timeout: 30_000 })).rejects.toMatchObject({
        code: 'ERR_SLIM',
        message: expect.stringMatching(/\/bin\/probe.*--keep \/bin\/probe/),
      });
      expect((await c.wait()).slimMissing).toContain('/bin/probe');
    } finally {
      await rt.shutdown();
    }
  });

  test('files (the default) keeps whole every file the start read; chunks removes more', async () => {
    // httpd's start does not run busybox itself; kept, so that exec has a shell
    const files = await slimHello('slim-files', { keep: ['/bin/busybox'] });
    const chunks = await slimHello('slim-chunks', { mode: 'chunks', keep: ['/bin/busybox'] });
    expect(chunks.slim!.removed).toBeGreaterThanOrEqual(files.slim!.removed);
    const rt = await createRuntime({ images: [await loadImage(files.dir)] });
    try {
      const c = await rt.run('hello');
      await c.ready();
      // the files httpd's start read, read whole: nothing of them was removed
      const r = await c.exec('sh', [
        '-c',
        'cat /bin/busybox-extras /lib/ld-musl-aarch64.so.1 /www/index.html > /dev/null',
      ]);
      expect(r.exitCode).toBe(0);
    } finally {
      await rt.shutdown();
    }
  });

  test('a keep list without what the start needs fails, and names it', async () => {
    await expect(slimHello('slim-bad', { trace: false, keep: ['/www'] })).rejects.toThrow(
      /the start read a part of \/(bin|lib)\/.* that --slim removed: keep .* with --keep \//,
    );
  });

  test('a keep path the image does not have fails, and names it', async () => {
    await expect(slimHello('slim-none', { keep: ['/nope/lib.so'] })).rejects.toThrow(
      '--keep /nope/lib.so: the image has no such path',
    );
  });
});

describe('a saved profile', () => {
  /**
   * Build the hello image with a probe, from a saved profile or by starting it.
   *
   * @param name - Its directory's name in the work directory.
   * @param fromProfile - The saved profile.
   * @returns The build's result.
   */
  async function buildHello(name: string, fromProfile?: BuildProfile) {
    const tar = join(work, `${name}.tar`);
    writeFileSync(tar, writeTar(await helloLayer(join(homedir(), '.cache', 'untainer'))));
    return buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      {
        outDir: join(work, name),
        builder,
        probe: 'http:8080/',
        ...(fromProfile ? { fromProfile } : {}),
      },
    );
  }

  test('builds the same image again without starting it', async () => {
    const first = await buildHello('profiled');
    const profile = JSON.parse(
      readFileSync(join(first.dir, 'profile.json'), 'utf8'),
    ) as BuildProfile;
    expect(profile.blocks.length).toBeGreaterThan(0);
    expect(profile.readOrder.length).toBeGreaterThan(0);
    const again = await buildHello('from-profile', profile);
    expect(again.timings).not.toHaveProperty('profile');
    expect(again.manifest).toEqual(first.manifest);
    expect(readFileSync(join(again.dir, 'profile.json'), 'utf8')).toBe(
      readFileSync(join(first.dir, 'profile.json'), 'utf8'),
    );
    for (const part of first.manifest.layers[0]!.boot!.parts) {
      expect(sha256(join(again.dir, 'boot', `${part.hash}.bin`))).toBe(part.hash);
    }
  });

  test('three builds record the same manifest, memory included', async () => {
    const builds = [];
    for (const n of [1, 2, 3]) builds.push(await buildHello(`repeat-${n}`));
    expect(builds[0]!.manifest.profile?.memoryMiB).toBeGreaterThan(0);
    for (const b of builds.slice(1)) expect(b.manifest).toEqual(builds[0]!.manifest);
  });

  test('a profile of another image is ERR_DIGEST', async () => {
    const first = await buildHello('profiled-other');
    const profile = JSON.parse(
      readFileSync(join(first.dir, 'profile.json'), 'utf8'),
    ) as BuildProfile;
    await expect(
      buildHello('from-other', { ...profile, built: `sha256:${'0'.repeat(64)}` }),
    ).rejects.toMatchObject({ code: 'ERR_DIGEST' });
  });
});

describe('a profile script', () => {
  /**
   * Build the hello image with a probe, and a profile script or none.
   *
   * @param name - Its directory's name in the work directory.
   * @param profileScript - The script.
   * @returns The build's result.
   */
  async function buildHello(name: string, profileScript?: string) {
    const tar = join(work, `${name}.tar`);
    writeFileSync(tar, writeTar(await helloLayer(join(homedir(), '.cache', 'untainer'))));
    return buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      {
        outDir: join(work, name),
        builder,
        probe: 'http:8080/',
        ...(profileScript ? { profileScript } : {}),
      },
    );
  }

  /**
   * The bytes of an image's boot bundle.
   *
   * @param result - A build's result.
   * @returns The sum of its parts.
   */
  const bootBytes = (result: Awaited<ReturnType<typeof buildHello>>) =>
    result.manifest.layers[0]!.boot!.parts.reduce((n, p) => n + p.size, 0);

  test('what the script reads goes into the boot bundle', async () => {
    const plain = await buildHello('script-none');
    const loaded = await buildHello('script-load', 'cat /bin/probe /bin/busybox > /dev/null');
    expect(bootBytes(loaded)).toBeGreaterThan(bootBytes(plain));
  });

  test('a script that fails fails the build, with its message', async () => {
    await expect(buildHello('script-fail', 'echo no table here >&2; exit 3')).rejects.toThrow(
      /the profile script failed \(exit code 3\): no table here/,
    );
  });
});
