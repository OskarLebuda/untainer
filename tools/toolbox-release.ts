// Prepare the release that mirrors the build toolbox: the pinned Alpine packages, their
// checksums, and release notes that name each package's license and the exact sources it was
// built from (some packages are GPL, so redistributing their binaries means pointing at them).
// It only writes files; publishing is a separate, deliberate step.
//
//   node tools/toolbox-release.ts [outDir]     default: dist/toolbox-v1
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { readTar } from '../packages/untainer/src/build/tar.ts';
import { packageBytes, TOOLBOX_PACKAGES } from '../packages/untainer/src/build/toolbox.ts';

const TAG = 'toolbox-v1';
const ALPINE = 'v3.24';
const out = resolve(process.argv[2] ?? join('dist', TAG));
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
  for await (const entry of readTar(content(), { concatenated: true })) {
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

const sums: string[] = [];
const rows: string[] = [];
for (const pkg of TOOLBOX_PACKAGES) {
  const file = `${pkg.name}-${pkg.version}.apk`;
  const bytes = await packageBytes(pkg, { cacheDir: defaultCacheDir() });
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== pkg.sha256) throw new Error(`${file} does not match its pin`);
  writeFileSync(join(out, file), bytes);
  sums.push(`${sha}  ${file}`);
  const info = await pkginfo(bytes);
  const aports = `https://gitlab.alpinelinux.org/alpine/aports/-/tree/${info.commit}/${pkg.repo}/${info.origin}`;
  rows.push(
    `| \`${pkg.name}\` | ${pkg.version} | ${info.license} | [${pkg.repo}/${info.origin} @ ${info.commit!.slice(0, 12)}](${aports}) | ${info.url} |`,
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
patches Alpine applies. Those archives, including the sources of the GPL- and LGPL-licensed
packages, are also kept by Alpine at https://distfiles.alpinelinux.org/distfiles/${ALPINE}/.

## Checksums (SHA-256)

\`\`\`
${sums.join('\n')}
\`\`\`
`;
writeFileSync(join(out, 'RELEASE.md'), notes);
console.log(out);
