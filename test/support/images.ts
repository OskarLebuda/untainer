import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Builder } from '../../src/build/builder.ts';
import { buildFromLayers, defaultCacheDir } from '../../src/build/build.ts';
import { writeTar } from '../../src/build/tar.ts';
import { alpinePackage, TOOLBOX_PACKAGES } from '../../src/build/toolbox.ts';
import { loadImage } from '../../src/node.ts';
import type { Image } from '../../src/types/image.ts';
import type { TarEntryInput } from '../../src/types/tar.ts';
import type { ToolboxPackage } from '../../src/types/toolbox.ts';
import { capabilityXattr } from './synthetic.ts';

/**
 * The release that keeps the test image's own packages after Alpine has replaced them, as
 * `TOOLBOX_MIRROR` does for the toolbox (made by `tools/toolbox-release.ts test`). New pins need
 * a new release: until it is there, only Alpine's CDN has them.
 */
export const TEST_PACKAGES_MIRROR =
  'https://github.com/OskarLebuda/untainer-images/releases/download/test-packages-v1';

export const BUSYBOX_STATIC: ToolboxPackage = {
  repo: 'main',
  name: 'busybox-static',
  version: '1.37.0-r35',
  sha256: 'dccb891593802ade9f50584c5f88f1e7f3899e34bb13b4c5d9c56ee37441b0f8',
};
export const BUSYBOX_EXTRAS: ToolboxPackage = {
  repo: 'main',
  name: 'busybox-extras',
  version: '1.37.0-r35',
  sha256: '99d6001b9d06c06eff8acdecdc3b9b54c1c278f828423c073f50303ca589b9e8',
};
/** The packages only the tests use: the image's others come from the toolbox. */
export const TEST_PACKAGES: readonly ToolboxPackage[] = [BUSYBOX_STATIC, BUSYBOX_EXTRAS];
export const MUSL = TOOLBOX_PACKAGES.find((p) => p.name === 'musl')!;
const APPLETS =
  'sh ash cat echo id ls pwd sleep true false hostname touch rm stat pidof wget grep wc mkdir sed awk cut head tail env ps kill nc md5sum readlink find chmod chown cp mv ln test printf seq uname date tr sort uniq'.split(
    ' ',
  );
const CAP_NET_BIND_SERVICE = 10;

/** The OCI config of the hello image: httpd on 8080, serving /www. */
export const HELLO_CONFIG = {
  Cmd: ['/bin/httpd', '-f', '-v', '-p', '8080', '-h', '/www'],
  Env: ['PATH=/usr/sbin:/usr/bin:/sbin:/bin'],
  WorkingDir: '/www',
  ExposedPorts: { '8080/tcp': {} },
};

/**
 * The test image `hello`: static BusyBox with the applets the tests use, httpd from
 * busybox-extras (dynamically linked, so the musl loader is in too), a page in /www, a user `app`
 * (1000) in groups `app` and `extra`, and the `probe` test program three times: plain, with
 * `cap_net_bind_service+ep`, and setuid root. Built with the real build on first use and cached
 * under a hash of its layer, so a change to the recipe builds it again.
 *
 * @returns The image, loaded from its directory.
 * @throws {Error} When a package cannot be fetched or the build fails.
 */
export async function helloImage(): Promise<Image> {
  return loadImage(await helloImageDir());
}

/**
 * The directory of the test image `hello` (see `helloImage()`), built on first use.
 *
 * @returns The image directory.
 * @throws {Error} When a package cannot be fetched or the build fails.
 */
export async function helloImageDir(): Promise<string> {
  const cacheDir = defaultCacheDir();
  const layer = writeTar(await helloLayer(cacheDir));
  const hash = createHash('sha256').update(layer).update(buildCode()).digest('hex').slice(0, 12);
  const dir = join(cacheDir, 'test-images', `hello-${hash}`);
  if (!existsSync(join(dir, 'manifest.json'))) {
    mkdirSync(join(cacheDir, 'test-images'), { recursive: true });
    // test files build in parallel: each builds into its own directory, the first rename wins
    const temp = `${dir}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const tar = `${temp}.tar`;
    writeFileSync(tar, layer);
    const builder = await Builder.start({ cacheDir });
    try {
      await buildFromLayers(
        {
          tars: [tar],
          name: 'hello',
          config: HELLO_CONFIG,
          source: { type: 'test', ref: 'hello' },
        },
        { outDir: temp, cacheDir, builder, probe: 'http:8080/' },
      );
      try {
        renameSync(temp, dir);
      } catch {
        // another test file was first; its image is the same
      }
    } finally {
      await builder.close();
      rmSync(temp, { recursive: true, force: true });
      rmSync(tar, { force: true });
    }
  }
  return dir;
}

/**
 * The code that turns layers into an image directory (src/build and the guest's build script), so
 * that a cached test image is built again when the build changes, not only when its layer does.
 *
 * @returns The files' contents, in name order.
 */
function buildCode(): string {
  const src = new URL('../../src/', import.meta.url);
  const dir = new URL('build/', src);
  return [
    ...readdirSync(dir)
      .sort()
      .map((f) => readFileSync(new URL(f, dir), 'utf8')),
    readFileSync(new URL('guest/build.ts', src), 'utf8'),
  ].join('\n');
}

/**
 * The single layer of the hello image.
 *
 * @param cacheDir - Where the Alpine packages are cached.
 * @returns Its tar entries.
 */
export async function helloLayer(cacheDir: string): Promise<TarEntryInput[]> {
  const busybox = await packageFile(BUSYBOX_STATIC, 'bin/busybox.static', cacheDir);
  const extras = await packageFile(BUSYBOX_EXTRAS, 'bin/busybox-extras', cacheDir);
  const loader = await packageFile(MUSL, 'lib/ld-musl-aarch64.so.1', cacheDir);
  const probe = new Uint8Array(readFileSync(new URL('../fixtures/probe.aarch64', import.meta.url)));
  return [
    dir('bin'),
    dir('lib'),
    dir('www'),
    dir('etc'),
    dir('tmp', 0o1777),
    dir('root', 0o700),
    dir('home'),
    dir('home/app', 0o755, 1000),
    { name: 'bin/busybox', mode: 0o755, data: busybox },
    ...APPLETS.map((a) => ({
      name: `bin/${a}`,
      type: 'symlink' as const,
      mode: 0o777,
      linkname: 'busybox',
    })),
    { name: 'bin/busybox-extras', mode: 0o755, data: extras },
    { name: 'bin/httpd', type: 'symlink', mode: 0o777, linkname: 'busybox-extras' },
    { name: 'lib/ld-musl-aarch64.so.1', mode: 0o755, data: loader },
    { name: 'bin/probe', mode: 0o755, data: probe },
    {
      name: 'bin/probe-bind',
      mode: 0o755,
      data: probe,
      xattrs: { 'security.capability': capabilityXattr(CAP_NET_BIND_SERVICE) },
    },
    { name: 'bin/probe-suid', mode: 0o4755, data: probe },
    { name: 'www/index.html', data: text('hello from untainer\n') },
    {
      name: 'etc/passwd',
      data: text('root:x:0:0:root:/root:/bin/sh\napp:x:1000:1000:app:/home/app:/bin/sh\n'),
    },
    { name: 'etc/group', data: text('root:x:0:\napp:x:1000:\nextra:x:2000:app\nother:x:3000:\n') },
  ];
}

/**
 * One file's content from a pinned Alpine package.
 *
 * @param pkg - The package.
 * @param name - The file's path in it.
 * @param cacheDir - Where packages are cached.
 * @returns The file's bytes.
 * @throws {Error} When the package has no such file.
 */
async function packageFile(
  pkg: ToolboxPackage,
  name: string,
  cacheDir: string,
): Promise<Uint8Array> {
  const entries = await alpinePackage(pkg, { cacheDir, mirrors: [TEST_PACKAGES_MIRROR] });
  const entry = entries.find((e) => e.name === name);
  if (!entry) throw new Error(`${pkg.name} has no ${name}`);
  return entry.data;
}

/**
 * Encode text as UTF-8.
 *
 * @param s - Any text.
 * @returns Its bytes.
 */
function text(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/**
 * A directory entry owned by `uid`, in a group of the same number.
 *
 * @param name - Path in the layer.
 * @param mode - Permission bits.
 * @param uid - Owner.
 * @returns The tar entry.
 */
function dir(name: string, mode = 0o755, uid = 0): TarEntryInput {
  return { name, type: 'dir', mode, uid, gid: uid };
}
