// Prepare the release that mirrors the build toolbox: the pinned Alpine packages, their
// checksums, release notes that name each package's license and the exact recipe it was built
// from, for the GPL and LGPL packages the corresponding sources (the upstream archive and
// Alpine's recipe with its patches), and the license texts of every package (LICENSES.txt, taken
// from the upstream archives), so that the release carries them next to the binaries.
// It only writes files; publishing is a separate, deliberate step.
//
//   node tools/toolbox-release.ts [outDir]     default: dist/toolbox-v1
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { packageBytes, TOOLBOX_PACKAGES } from '../packages/untainer/src/build/toolbox.ts';
import {
  ALPINE,
  DISTFILES,
  digest,
  LICENSE_FILES,
  licenseTexts,
  pkginfo,
  recipeSources,
} from './alpine-sources.ts';

const TAG = 'toolbox-v1';
const out = resolve(process.argv[2] ?? join('dist', TAG));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const sums: string[] = [];
const rows: string[] = [];
const recipes = new Map<
  string,
  { dir: string; commit: string; origin: string; packages: string[]; licenses: string[] }
>();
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
  const recipe = recipes.get(`${dir}@${info.commit}`) ?? {
    dir,
    commit: info.commit!,
    origin: info.origin!,
    packages: [],
    licenses: [],
  };
  recipe.packages.push(`${pkg.name} ${pkg.version}`);
  recipe.licenses.push(info.license!);
  recipes.set(`${dir}@${info.commit}`, recipe);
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
const licenses: string[] = [];
for (const { dir, commit, origin, packages, licenses: ids } of recipes.values()) {
  const { archives } = await recipeSources(dir, commit);
  const [archive, bytes] = [...archives][0]!;
  const files = LICENSE_FILES[origin];
  if (!files) throw new Error(`no license files listed for ${origin}`);
  const texts = await licenseTexts(archive, bytes, files);
  licenses.push(
    [
      `${'='.repeat(78)}\n${packages.join(', ')}\nLicense: ${[...new Set(ids)].join('; ')}\nFrom: ${archive} (Alpine ${dir} at ${commit})\n${'='.repeat(78)}`,
      ...files.map((f, i) => `--- ${f} ---\n\n${texts[i]!.trimEnd()}\n`),
    ].join('\n\n'),
  );
}
const licenseFile = new TextEncoder().encode(
  `License texts of the packages in this release, taken from the upstream source archives the\nAlpine recipes name (checked against the recipes' sha512sums).\n\n${licenses.join('\n\n')}\n`,
);
writeFileSync(join(out, 'LICENSES.txt'), licenseFile);
sums.push(`${digest('sha256', licenseFile)}  LICENSES.txt`);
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

## License texts

\`LICENSES.txt\` has the license texts of all seven packages (copyright notices included), taken
from the upstream archives their recipes name and checked against the recipes' \`sha512sums\`.

## Checksums (SHA-256)

\`\`\`
${sums.join('\n')}
\`\`\`
`;
writeFileSync(join(out, 'RELEASE.md'), notes);
console.log(out);
