// Alpine package metadata, sources and license texts, shared by the tools that redistribute
// Alpine binaries (the toolbox mirror, the test image repository).
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readTar, writeTar } from '../packages/untainer/src/build/tar.ts';

export const ALPINE = 'v3.24';
export const APORTS_API =
  'https://gitlab.alpinelinux.org/api/v4/projects/alpine%2Faports/repository';
export const DISTFILES = `https://distfiles.alpinelinux.org/distfiles/${ALPINE}`;

// the license files of each recipe's upstream archive, relative to its top directory
export const LICENSE_FILES: Record<string, string[]> = {
  musl: ['COPYRIGHT'],
  zlib: ['LICENSE'],
  lz4: ['LICENSE', 'lib/LICENSE'],
  'util-linux': ['libuuid/COPYING', 'Documentation/licenses/COPYING.BSD-3-Clause'],
  'erofs-utils': ['COPYING', 'LICENSES/GPL-2.0', 'LICENSES/Apache-2.0', 'LICENSES/MIT'],
  attr: ['doc/COPYING', 'doc/COPYING.LGPL'],
  busybox: ['LICENSE'],
};
/**
 * Read the `.PKGINFO` of an Alpine package.
 *
 * @param apk - The package file's bytes.
 * @returns Its fields; repeated fields keep the last value.
 * @throws {Error} When the package has no `.PKGINFO`.
 */
export async function pkginfo(apk: Uint8Array): Promise<Record<string, string>> {
  /**
   * Hand the decompressed package to the tar reader.
   *
   * @returns An async iterator over one chunk.
   * @yields The whole uncompressed package.
   */
  async function* content(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array(gunzipSync(apk));
  }
  for await (const entry of readTar(content(), { concatenated: true, data: true })) {
    if (entry.name !== '.PKGINFO') continue;
    const fields: Record<string, string> = {};
    for (const line of new TextDecoder().decode(entry.data).split('\n')) {
      const m = /^(\w+) = (.*)$/.exec(line);
      if (m) fields[m[1]!] = m[2]!;
    }
    return fields;
  }
  throw new Error('no .PKGINFO');
}

/**
 * Download a file.
 *
 * @param url - Where it is.
 * @returns Its bytes.
 * @throws {Error} When the server does not answer 200.
 */
export async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * A digest as hex.
 *
 * @param algorithm - `sha256` or `sha512`.
 * @param data - The bytes.
 * @returns The hex digest.
 */
export function digest(algorithm: 'sha256' | 'sha512', data: Uint8Array): string {
  return createHash(algorithm).update(data).digest('hex');
}

/**
 * Collect the corresponding source of one Alpine package recipe at one aports commit: every
 * file of the recipe's directory, and every upstream archive its `sha512sums` names, from
 * Alpine's distfiles, checked against those sums.
 *
 * @param dir - The recipe's directory in aports, such as `main/attr`.
 * @param commit - The aports commit the packages were built from.
 * @param distfiles - Alpine's source mirror for the release (default: the toolbox's, v3.24).
 * @returns The recipe as a reproducible `.tar.gz` and the upstream archives, by file name.
 * @throws {Error} When a file is missing or does not match the recipe's checksum.
 */
export async function recipeSources(
  dir: string,
  commit: string,
  distfiles = DISTFILES,
): Promise<{ recipe: Uint8Array; archives: Map<string, Uint8Array> }> {
  // the tree API answers 20 entries a page by default
  const tree: Array<{ name: string; type: string }> = [];
  for (let page = 1; ; page++) {
    const url = `${APORTS_API}/tree?path=${encodeURIComponent(dir)}&ref=${commit}&per_page=100&page=${page}`;
    const entries = (await (await fetch(url)).json()) as Array<{ name: string; type: string }>;
    tree.push(...entries);
    if (entries.length < 100) break;
  }
  const files = new Map<string, Uint8Array>();
  for (const entry of tree.filter((e) => e.type === 'blob')) {
    const path = encodeURIComponent(`${dir}/${entry.name}`);
    files.set(entry.name, await download(`${APORTS_API}/files/${path}/raw?ref=${commit}`));
  }
  const apkbuild = new TextDecoder().decode(files.get('APKBUILD'));
  const sums = /^sha512sums="([^"]*)"/m.exec(apkbuild)?.[1] ?? '';
  const archives = new Map<string, Uint8Array>();
  // a recipe without upstream sources (alpine-base) lists none
  for (const line of sums
    .trim()
    .split('\n')
    .filter((l) => l.trim())) {
    const [sum, name] = line.trim().split(/\s+/) as [string, string];
    const bytes = files.get(name) ?? (await download(`${distfiles}/${name}`));
    if (digest('sha512', bytes) !== sum) throw new Error(`${dir}: ${name} does not match its sum`);
    if (!files.has(name)) archives.set(name, bytes);
  }
  const recipe = gzipSync(
    writeTar([
      { name: `${dir}/`, type: 'dir', mode: 0o755 },
      ...[...files].map(([name, data]) => ({ name: `${dir}/${name}`, mode: 0o644, data })),
    ]),
    { level: 9 },
  );
  return { recipe: new Uint8Array(recipe), archives };
}

/**
 * Read license files out of an upstream source archive.
 *
 * @param name - The archive's file name (`.tar.gz`, `.tar.xz` or `.tar.bz2`; xz and bzip2 go
 *   through the system's tools, which Node does not have).
 * @param bytes - The archive.
 * @param files - Paths below the archive's top directory.
 * @returns The text of each file, in the order asked for.
 * @throws {Error} When a file is not in the archive.
 */
export async function licenseTexts(
  name: string,
  bytes: Uint8Array,
  files: string[],
): Promise<string[]> {
  // Node decompresses gzip itself; xz and bzip2 go through the system's tools
  const tar = name.endsWith('.xz')
    ? execFileSync('xz', ['-dc'], { input: bytes, maxBuffer: 1 << 30 })
    : name.endsWith('.bz2')
      ? execFileSync('bzip2', ['-dc'], { input: bytes, maxBuffer: 1 << 30 })
      : gunzipSync(bytes);
  /**
   * Hand the uncompressed archive to the tar reader.
   *
   * @returns An async iterator over one chunk.
   * @yields The whole archive.
   */
  async function* content(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array(tar);
  }
  const found = new Map<string, string>();
  for await (const entry of readTar(content(), { data: true })) {
    const path = entry.name.slice(entry.name.indexOf('/') + 1);
    if (files.includes(path)) found.set(path, new TextDecoder().decode(entry.data));
  }
  return files.map((f) => {
    const text = found.get(f);
    if (text === undefined) throw new Error(`${name} has no ${f}`);
    return text;
  });
}

/**
 * The license files of a source archive, found by name (COPYING, LICENSE, LICENCE, COPYRIGHT,
 * with any suffix) in its top directory and one level below. Streams the archive, so a large one
 * (gcc) is never held uncompressed.
 *
 * @param name - The archive's file name (`.tar.gz`, `.tar.xz` or `.tar.bz2`).
 * @param bytes - The archive.
 * @returns Each file's path below the top directory and its text, in archive order.
 */
export async function findLicenseTexts(
  name: string,
  bytes: Uint8Array,
): Promise<Array<{ path: string; text: string }>> {
  const tool = name.endsWith('.xz') ? 'xz' : name.endsWith('.bz2') ? 'bzip2' : 'gzip';
  const child = spawn(tool, ['-dc'], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.end(bytes);
  const found: Array<{ path: string; text: string }> = [];
  for await (const entry of readTar(child.stdout as AsyncIterable<Uint8Array>, { data: true })) {
    const path = entry.name.replace(/^\.\//, '').split('/').slice(1).join('/');
    const parts = path.split('/');
    if (entry.type !== 'file' || parts.length > 2) continue;
    if (/^(COPYING|LICEN[CS]E|COPYRIGHT)([._-].*)?$/i.test(parts.at(-1)!)) {
      found.push({ path, text: new TextDecoder().decode(entry.data) });
    }
  }
  return found;
}
