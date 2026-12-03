// Prepare the release that mirrors the build toolbox: the pinned Alpine packages, their
// checksums, release notes that name each package's license and the exact recipe it was built
// from, and, for the GPL and LGPL packages, the corresponding sources (the upstream archive and
// Alpine's recipe with its patches), so that the release carries them next to the binaries.
// It only writes files; publishing is a separate, deliberate step.
//
//   node tools/toolbox-release.ts [outDir]     default: dist/toolbox-v1
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { readTar, writeTar } from '../packages/untainer/src/build/tar.ts';
import { packageBytes, TOOLBOX_PACKAGES } from '../packages/untainer/src/build/toolbox.ts';

const TAG = 'toolbox-v1';
const ALPINE = 'v3.24';
const APORTS_API = 'https://gitlab.alpinelinux.org/api/v4/projects/alpine%2Faports/repository';
const DISTFILES = `https://distfiles.alpinelinux.org/distfiles/${ALPINE}`;
const out = resolve(process.argv[2] ?? join('dist', TAG));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/**
 * Read the `.PKGINFO` of an Alpine package.
 *
 * @param apk - The package file's bytes.
 * @returns Its fields; repeated fields keep the last value.
 * @throws {Error} When the package has no `.PKGINFO`.
 */
async function pkginfo(apk: Uint8Array): Promise<Record<string, string>> {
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
async function download(url: string): Promise<Uint8Array> {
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
function digest(algorithm: 'sha256' | 'sha512', data: Uint8Array): string {
  return createHash(algorithm).update(data).digest('hex');
}

/**
 * Collect the corresponding source of one Alpine package recipe at one aports commit: every
 * file of the recipe's directory, and every upstream archive its `sha512sums` names, from
 * Alpine's distfiles, checked against those sums.
 *
 * @param dir - The recipe's directory in aports, such as `main/attr`.
 * @param commit - The aports commit the packages were built from.
 * @returns The recipe as a reproducible `.tar.gz` and the upstream archives, by file name.
 * @throws {Error} When a file is missing or does not match the recipe's checksum.
 */
async function recipeSources(
  dir: string,
  commit: string,
): Promise<{ recipe: Uint8Array; archives: Map<string, Uint8Array> }> {
  const tree = (await (
    await fetch(`${APORTS_API}/tree?path=${encodeURIComponent(dir)}&ref=${commit}`)
  ).json()) as Array<{ name: string; type: string }>;
  const files = new Map<string, Uint8Array>();
  for (const entry of tree.filter((e) => e.type === 'blob')) {
    const path = encodeURIComponent(`${dir}/${entry.name}`);
    files.set(entry.name, await download(`${APORTS_API}/files/${path}/raw?ref=${commit}`));
  }
  const apkbuild = new TextDecoder().decode(files.get('APKBUILD'));
  const sums = /^sha512sums="([^"]*)"/m.exec(apkbuild)?.[1] ?? '';
  const archives = new Map<string, Uint8Array>();
  for (const line of sums.trim().split('\n')) {
    const [sum, name] = line.trim().split(/\s+/) as [string, string];
    const bytes = files.get(name) ?? (await download(`${DISTFILES}/${name}`));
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

const sums: string[] = [];
const rows: string[] = [];
const copyleft = new Map<string, { dir: string; commit: string; packages: string[] }>();
for (const pkg of TOOLBOX_PACKAGES) {
  const file = `${pkg.name}-${pkg.version}.apk`;
  const bytes = await packageBytes(pkg, { cacheDir: defaultCacheDir() });
  const sha = digest('sha256', bytes);
  if (sha !== pkg.sha256) throw new Error(`${file} does not match its pin`);
  writeFileSync(join(out, file), bytes);
  sums.push(`${sha}  ${file}`);
  const info = await pkginfo(bytes);
  const dir = `${pkg.repo}/${info.origin}`;
  const aports = `https://gitlab.alpinelinux.org/alpine/aports/-/tree/${info.commit}/${dir}`;
  rows.push(
    `| \`${pkg.name}\` | ${pkg.version} | ${info.license} | [${dir} @ ${info.commit!.slice(0, 12)}](${aports}) | ${info.url} |`,
  );
  if (/GPL/.test(info.license ?? '')) {
    const key = `${dir}@${info.commit}`;
    const entry = copyleft.get(key) ?? { dir, commit: info.commit!, packages: [] };
    entry.packages.push(`\`${pkg.name}\``);
    copyleft.set(key, entry);
  }
}

const sources: string[] = [];
for (const { dir, commit, packages } of copyleft.values()) {
  const { recipe, archives } = await recipeSources(dir, commit);
  const recipeFile = `aports-${dir.replace('/', '-')}-${commit.slice(0, 12)}.tar.gz`;
  writeFileSync(join(out, recipeFile), recipe);
  sums.push(`${digest('sha256', recipe)}  ${recipeFile}`);
  for (const [name, bytes] of archives) {
    writeFileSync(join(out, name), bytes);
    sums.push(`${digest('sha256', bytes)}  ${name}`);
  }
  sources.push(
    `| ${packages.join(', ')} | \`${[...archives.keys()].join('`, `')}\` | \`${recipeFile}\` |`,
  );
}
writeFileSync(join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);

const notes = `# ${TAG}: build toolbox packages

A mirror of the Alpine Linux packages that \`untainer build\` uses in its builder VM
(\`mkfs.erofs\` and the libraries it needs, and \`getfattr\` for tests), for aarch64, from
Alpine ${ALPINE}. Alpine keeps only the newest build of each package, so these exact versions
disappear from its CDN after an update; this release keeps them available.

The checksums the build trusts are the ones pinned in the repository
(\`packages/untainer/src/build/toolbox.ts\`), not the ones in this release: a release can be
edited, the source of truth cannot change unseen. \`SHA256SUMS\` here is for convenience and must
match them.

| Package | Version | License | Alpine build recipe (aports) | Upstream |
| --- | --- | --- | --- | --- |
${rows.join('\n')}

These are Alpine's binary packages, unmodified. Each package's build recipe is the \`APKBUILD\`
in the linked aports directory, at the exact commit the package was built from (the \`commit\`
field of its \`.PKGINFO\`); it names the upstream source archives and their checksums, and the
patches Alpine applies.

## Sources of the GPL and LGPL packages

The corresponding sources of the packages under the GPL or the LGPL are attached to this
release: the upstream archive as Alpine's recipe names it (from
${DISTFILES}/, checked against the recipe's \`sha512sums\`), and the recipe itself (its
\`APKBUILD\` and patches, at the commit above). Building the recipe with Alpine's \`abuild\` on
Alpine ${ALPINE} for aarch64 gives these packages.

| Packages | Upstream archive | Recipe (APKBUILD and patches) |
| --- | --- | --- |
${sources.join('\n')}

## Checksums (SHA-256)

\`\`\`
${sums.join('\n')}
\`\`\`
`;
writeFileSync(join(out, 'RELEASE.md'), notes);
console.log(out);
