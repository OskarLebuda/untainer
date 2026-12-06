// The build toolbox: a handful of pinned Alpine packages (mkfs.erofs, getfattr and the libraries
// they need), unpacked on the host and served to the builder VM over 9p. The VM itself boots
// unkernel's base shell, so builds need no distro image and no network in the guest.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { UntainerError } from '../core/errors.ts';
import type { TarEntry } from '../types/tar.ts';
import type { ToolboxFile, ToolboxOptions, ToolboxPackage } from '../types/toolbox.ts';
import { readTar } from './tar.ts';

const ALPINE = 'https://dl-cdn.alpinelinux.org/alpine/v3.24';
/**
 * The release that keeps the pinned packages after Alpine has replaced them (`toolbox-v1` in the
 * test images' repository, with their sources and license texts), tried after Alpine's CDN and
 * any mirror given.
 */
export const TOOLBOX_MIRROR =
  'https://github.com/OskarLebuda/untainer-images/releases/download/toolbox-v1';

/**
 * The pinned packages. Alpine keeps only the newest build of each package, so a pin stops
 * resolving on Alpine's CDN after an update; the cache and the mirrors keep it buildable.
 */
export const TOOLBOX_PACKAGES: readonly ToolboxPackage[] = [
  {
    repo: 'main',
    name: 'musl',
    version: '1.2.6-r3',
    sha256: '2e17864102278d9049c3a56f1bceed9e8cf287065617e579325123443daed8a5',
  },
  {
    repo: 'main',
    name: 'zlib',
    version: '1.4-r0',
    sha256: 'd3e30d012a3445222b0b4a28f1d4d97ce67387f8b48561921111696da174f0de',
  },
  {
    repo: 'main',
    name: 'lz4-libs',
    version: '1.10.0-r1',
    sha256: 'af6cbe553adda941e04ac40cf0123455b714d65392472389113e7d6dcebbd8d8',
  },
  {
    repo: 'main',
    name: 'libuuid',
    version: '2.42.3-r1',
    sha256: '9ce20c7ffe2ccaa7c321893c10564abbca13c3f2edb82f60a35f1f68e004f86c',
  },
  {
    repo: 'community',
    name: 'erofs-utils',
    version: '1.9.1-r0',
    sha256: '327e99ccadd7523bd00018e87f437b7f7a27eb6dbd2b5f9cdf0d3e794061136f',
  },
  {
    repo: 'main',
    name: 'libattr',
    version: '2.5.2-r2',
    sha256: '81d6c5b5eca04c2a1499407b4fbaf94bfb2ddb6c535ff4260dee862cf9803b2a',
  },
  {
    repo: 'main',
    name: 'attr',
    version: '2.5.2-r2',
    sha256: '54372a0e409593506ce0c237fd606f0cb0527abbfcee48adabf7e9db5292276e',
  },
];

/**
 * Get the toolbox's files: every pinned package from the cache, Alpine's CDN, a mirror or
 * `TOOLBOX_MIRROR`,
 * checked against its pinned SHA-256, then unpacked (package metadata left out).
 *
 * @param options - Cache directory, mirrors, fetch.
 * @returns The files and symlinks of all packages, in package order.
 * @throws {UntainerError} `ERR_DIGEST` when a downloaded package does not match its pin,
 *   `ERR_REGISTRY` when no source has a package any more (the message says to add a mirror).
 */
export async function toolboxFiles(options: ToolboxOptions): Promise<ToolboxFile[]> {
  const files: ToolboxFile[] = [];
  for (const pkg of TOOLBOX_PACKAGES) {
    for (const entry of await alpinePackage(pkg, options)) {
      if (entry.type === 'file') {
        files.push({ path: entry.name, type: 'file', mode: entry.mode, data: entry.data });
      }
      if (entry.type === 'symlink') {
        files.push({ path: entry.name, type: 'symlink', mode: 0o777, target: entry.linkname });
      }
    }
  }
  return files;
}

/**
 * The content of one pinned Alpine package: its tar entries, without the package metadata
 * (`.SIGN.*`, `.PKGINFO`, install scripts).
 *
 * @param pkg - The package and its pin.
 * @param options - Cache directory, mirrors, fetch.
 * @returns The package's directories, files and links.
 * @throws {UntainerError} `ERR_DIGEST` or `ERR_REGISTRY`, as `toolboxFiles()`.
 */
export async function alpinePackage(
  pkg: ToolboxPackage,
  options: ToolboxOptions,
): Promise<TarEntry[]> {
  const apk = await packageBytes(pkg, options);
  /**
   * Hand the package's gzip-decoded bytes to the tar reader.
   *
   * @returns An async iterator over one chunk.
   * @yields The whole uncompressed package.
   */
  async function* content(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array(gunzipSync(apk));
  }
  const entries: TarEntry[] = [];
  for await (const entry of readTar(content(), { concatenated: true })) {
    if (!entry.name.startsWith('.')) entries.push(entry);
  }
  return entries;
}

/**
 * The bytes of one pinned package (the whole `.apk` file), from the cache or downloaded and
 * verified into it.
 *
 * @param pkg - The package.
 * @param options - Cache directory, mirrors, fetch.
 * @returns The `.apk` file's bytes.
 * @throws {UntainerError} `ERR_DIGEST` or `ERR_REGISTRY`, as `toolboxFiles()`.
 */
export async function packageBytes(
  pkg: ToolboxPackage,
  options: ToolboxOptions,
): Promise<Uint8Array> {
  const file = `${pkg.name}-${pkg.version}.apk`;
  const dir = join(options.cacheDir, 'apks');
  const path = join(dir, file);
  const cached = await readFile(path).catch(() => undefined);
  if (cached && sha256(cached) === pkg.sha256) return new Uint8Array(cached);
  const fetcher = options.fetch ?? globalThis.fetch;
  const mirrors = [...(options.mirrors ?? []), TOOLBOX_MIRROR].map((m) => m.replace(/\/$/, ''));
  const sources = [
    `${ALPINE}/${pkg.repo}/aarch64/${file}`,
    ...[...new Set(mirrors)].map((m) => `${m}/${file}`),
  ];
  for (const url of sources) {
    const res = await fetcher(url).catch(() => undefined);
    if (!res?.ok) {
      await res?.body?.cancel();
      continue;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== pkg.sha256) {
      throw new UntainerError('ERR_DIGEST', `${url} does not match the pinned SHA-256 of ${file}`);
    }
    await mkdir(dir, { recursive: true });
    // parallel builds may fetch the same package: each writes its own temporary file, and the
    // rename of verified, identical bytes is the same whoever comes last
    const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temp, bytes);
    await rename(temp, path);
    return bytes;
  }
  throw new UntainerError(
    'ERR_REGISTRY',
    `no source has ${file} any more (Alpine keeps only the newest build, and ${TOOLBOX_MIRROR} ` +
      `did not give it either); add a mirror that holds it`,
  );
}

/**
 * Hash bytes with SHA-256.
 *
 * @param bytes - Any bytes.
 * @returns The digest as hex.
 */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
