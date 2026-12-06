// Put test images into a separate repository of test images, so that tests and the site can run an
// image straight from GitHub (`gh:owner/repo/<path>#<tag>`, `jsdelivr:...`). Images never go into
// this repository: binary chunks would stay in its history for good.
//
//   node tools/publish-test-image.ts <git remote> [image ...] [--push]
//
// image: `hello` (the test image, at `hello/`) or a directory that `untainer build` wrote from an
// Alpine-based OCI image, as `dir` or `dir:path` (`dist/node-24-alpine-boot:node-24-alpine` puts
// it at `node-24-alpine/`). Default: hello. Without --push it is a dry run: the commits are made in
// a temporary clone and the repository's size and the release assets are shown.
//
// Git gets only the image, its README.md (where every file of the image comes from, its packages
// and licenses) and its LICENSES.txt. The corresponding source of the GPL and LGPL code in it (the
// upstream archives and Alpine's recipes, checked against the recipes' sha512sums) goes to a
// GitHub release on the image's tag, whose README lists which file belongs to which package: the
// archives would stay in the repository's history for good, and some are near GitHub's 100 MiB
// limit for a file. An image is tagged `<path>-<first 12 of the layer digest>`, so a reference
// can be pinned; a tag that exists already is not moved, and its release is completed instead.
// A commit's date is the newest build date of the image's packages, so the same image and the same
// parent give the same commit hash.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { parseReference } from '../packages/untainer/src/build/reference.ts';
import { RegistryClient } from '../packages/untainer/src/build/registry.ts';
import { readTar } from '../packages/untainer/src/build/tar.ts';
import { packageBytes } from '../packages/untainer/src/build/toolbox.ts';
import type { ToolboxPackage } from '../packages/untainer/src/types/toolbox.ts';
import {
  BUSYBOX_EXTRAS,
  BUSYBOX_STATIC,
  helloImageDir,
  MUSL,
} from '../packages/untainer/test/support/images.ts';
import {
  ALPINE,
  findLicenseTexts,
  LICENSE_FILES,
  licenseTexts,
  pkginfo,
  recipeSources,
} from './alpine-sources.ts';

/** One file of an image's release: corresponding source of packages in the image. */
interface ReleaseAsset {
  /** The asset's name. */
  name: string;
  data: Uint8Array;
  /** The packages (or files of the image) it is the source of. */
  of: string;
  /** What it is: the upstream source, Alpine's recipe and patches, ... */
  what: string;
}

/** What one image puts into the repository and its release. */
interface ImageEntry {
  /** Its directory in the repository. */
  path: string;
  /** The image's directory on this machine. */
  from: string;
  tag: string;
  readme: string;
  licenses: string;
  assets: ReleaseAsset[];
  /** The commit's date: the newest build date of its packages, seconds since the epoch. */
  built: number;
  message: string;
}

/** One package of Alpine's database in an image (`lib/apk/db/installed`). */
interface InstalledPackage {
  name: string;
  version: string;
  license: string;
  origin: string;
  commit: string;
  /** Build time, seconds since the epoch. */
  built: number;
}

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const [remote, ...images] = args;
const push = process.argv.includes('--push');
if (!remote) {
  console.error('usage: node tools/publish-test-image.ts <git remote> [image ...] [--push]');
  process.exit(1);
}
const slug = githubSlug(remote);
const entries: ImageEntry[] = [];
for (const image of images.length ? images : ['hello']) {
  entries.push(image === 'hello' ? await helloEntry() : await alpineEntry(image));
}
await publish(remote, entries, push);

/**
 * The `owner/repo` of a GitHub remote.
 *
 * @param url - `git@github.com:owner/repo.git` or `https://github.com/owner/repo(.git)`.
 * @returns `owner/repo`.
 * @throws {Error} For a remote that is not on GitHub (releases need GitHub).
 */
function githubSlug(url: string): string {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!match) throw new Error(`${url}: not a GitHub repository (the sources go to its releases)`);
  return match[1]!;
}

/**
 * A name GitHub keeps as it is for a release asset.
 *
 * @param name - A file name.
 * @returns It, with anything but letters, digits, `.`, `-`, `_` and `+` as `.`.
 */
function assetName(name: string): string {
  return name.replace(/[^A-Za-z0-9._+-]/g, '.');
}

/**
 * Bytes for people.
 *
 * @param bytes - A byte count.
 * @returns Such as `2.5 MB` or `12.3 kB`.
 */
function size(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} kB`;
}

/**
 * The README section that says where the corresponding source is: the release, and which of its
 * files belongs to which package.
 *
 * @param tag - The image's tag, which is also its release's.
 * @param assets - The release's files.
 * @returns Markdown.
 */
function sourcesSection(tag: string, assets: ReleaseAsset[]): string {
  const release = `https://github.com/${slug}/releases/tag/${tag}`;
  const rows = assets.map(
    (a) =>
      `| [\`${a.name}\`](https://github.com/${slug}/releases/download/${tag}/${a.name}) | ${size(a.data.length)} | ${a.of} | ${a.what} |`,
  );
  return `## Corresponding source

The source is not in this repository: it is attached to the release [\`${tag}\`](${release}) of
this image's tag. Its files, checked against the recipes' \`sha512sums\` where Alpine's:

| File | Size | Source of | What |
| --- | --- | --- | --- |
${rows.join('\n')}
`;
}

/**
 * The corresponding source of one Alpine recipe as release files: its upstream archives and the
 * recipe itself (APKBUILD and patches).
 *
 * @param dir - The recipe's directory in aports, such as `main/busybox`.
 * @param commit - The aports commit.
 * @param found - What `recipeSources` fetched.
 * @param of - The packages they are the source of.
 * @returns The release files.
 */
function recipeAssets(
  dir: string,
  commit: string,
  found: Awaited<ReturnType<typeof recipeSources>>,
  of: string,
): ReleaseAsset[] {
  return [
    ...[...found.archives].map(([file, data]) => ({
      name: assetName(file),
      data,
      of,
      what: 'upstream source',
    })),
    {
      name: assetName(`aports-${dir.replace('/', '-')}-${commit.slice(0, 12)}.tar.gz`),
      data: found.recipe,
      of,
      what: `Alpine's recipe and patches (aports ${dir} at ${commit.slice(0, 12)})`,
    },
  ];
}

/**
 * The hello test image: a static BusyBox and a test program, from pinned Alpine packages.
 *
 * @returns What it puts into the repository and its release.
 */
async function helloEntry(): Promise<ImageEntry> {
  const path = 'hello';
  /** The Alpine packages the image takes files from, and which files. */
  const packages: Array<{ pkg: ToolboxPackage; files: string }> = [
    { pkg: BUSYBOX_STATIC, files: '`/bin/busybox` and its applet links' },
    { pkg: BUSYBOX_EXTRAS, files: '`/bin/busybox-extras` (httpd)' },
    { pkg: MUSL, files: '`/lib/ld-musl-aarch64.so.1` (the loader busybox-extras needs)' },
  ];
  const from = await helloImageDir();
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8')) as {
    layers: { digest: string; size: number }[];
  };
  const digest = manifest.layers[0]!.digest;
  const tag = `${path}-${digest.slice(7, 19)}`;
  const rows: string[] = [];
  const licenses: string[] = [];
  const assets: ReleaseAsset[] = [];
  const recipes = new Map<
    string,
    { dir: string; commit: string; license: string; packages: string[] }
  >();
  let built = 0;
  for (const { pkg, files } of packages) {
    const info = await pkginfo(await packageBytes(pkg, { cacheDir: defaultCacheDir() }));
    built = Math.max(built, Number(info.builddate));
    const dir = `${pkg.repo}/${info.origin}`;
    rows.push(
      `| ${files} | \`${pkg.name}\` ${pkg.version} | ${info.license} | [aports ${dir} @ ${info.commit!.slice(0, 12)}](https://gitlab.alpinelinux.org/alpine/aports/-/tree/${info.commit}/${dir}) |`,
    );
    const key = `${dir}@${info.commit}`;
    const recipe = recipes.get(key) ?? {
      dir,
      commit: info.commit!,
      license: info.license!,
      packages: [],
    };
    recipe.packages.push(`${pkg.name} ${pkg.version}`);
    recipes.set(key, recipe);
  }
  for (const { dir, commit, license, packages: names } of recipes.values()) {
    const found = await recipeSources(dir, commit);
    const [archive, bytes] = [...found.archives][0]!;
    const origin = dir.split('/')[1]!;
    const texts = await licenseTexts(archive, bytes, LICENSE_FILES[origin]!);
    licenses.push(
      [
        `${'='.repeat(78)}\n${names.join(', ')}\nLicense: ${license}\nFrom: ${archive} (Alpine ${dir} at ${commit})\n${'='.repeat(78)}`,
        ...LICENSE_FILES[origin]!.map((f, i) => `--- ${f} ---\n\n${texts[i]!.trimEnd()}\n`),
      ].join('\n\n'),
    );
    if (/GPL/.test(license)) assets.push(...recipeAssets(dir, commit, found, names.join(', ')));
  }
  const probe = new URL('../packages/untainer/test/fixtures/probe.c', import.meta.url);
  assets.push({
    name: 'probe.c',
    data: new Uint8Array(readFileSync(probe)),
    of: '`/bin/probe`, `/bin/probe-bind`, `/bin/probe-suid`',
    what: "untainer's test program",
  });
  return {
    path,
    from,
    tag,
    built,
    assets,
    message: 'feat: add hello test image',
    licenses: `License texts of the Alpine packages in ${path}.\n\n${licenses.join('\n\n')}\n`,
    readme: `# hello

Tag \`${tag}\`, layer \`${digest}\` (${manifest.layers[0]!.size} bytes uncompressed).

A static BusyBox serving a page on port 8080, a user \`app\` (uid 1000), and a small test program
three times (plain, with a file capability, setuid root). It is built by untainer's test suite
(\`helloImage()\` in \`packages/untainer/test/support/images.ts\`) from these Alpine ${ALPINE} packages for
aarch64, used unmodified:

| Files in the image | Package | License | Build recipe |
| --- | --- | --- | --- |
${rows.join('\n')}
| \`/bin/probe\`, \`/bin/probe-bind\` (with \`cap_net_bind_service\`), \`/bin/probe-suid\` (setuid root) | untainer's test program, statically linked with musl (Zig 0.16.0) | MIT (musl: MIT) | \`probe.c\` in the release below |

The license texts are in \`LICENSES.txt\`.

${sourcesSection(tag, assets)}`,
  };
}

/**
 * Read the Alpine packages installed in an OCI image and its Alpine release, from the layer tars
 * of the exact image the micro-image was built from.
 *
 * @param ref - The OCI reference.
 * @param digest - The digest it resolved to when the image was built.
 * @returns The packages and the release (such as 3.24.4).
 * @throws {Error} When the image has no Alpine package database.
 */
async function alpinePackages(
  ref: string,
  digest: string,
): Promise<{ packages: InstalledPackage[]; release: string }> {
  const reference = parseReference(`${ref.replace(/^docker\.io\/library\//, '')}@${digest}`);
  const registry = new RegistryClient({ cacheDir: defaultCacheDir() });
  const image = await registry.resolve(reference);
  let db = '';
  let release = '';
  for (const [i, layer] of image.layers.entries()) {
    const tar = await registry.layerTar(reference, layer, image.config.rootfs.diff_ids[i]!);
    for await (const entry of readTar(createReadStream(tar), { data: true })) {
      const name = entry.name.replace(/^\.\//, '');
      if (name === 'lib/apk/db/installed') db = new TextDecoder().decode(entry.data);
      if (name === 'etc/alpine-release') release = new TextDecoder().decode(entry.data).trim();
    }
  }
  if (!db) throw new Error(`${ref} has no Alpine package database`);
  const packages = db
    .trim()
    .split('\n\n')
    .map((block) => Object.fromEntries(block.split('\n').map((l) => [l[0], l.slice(2)])))
    .map((f) => ({
      name: f.P!,
      version: f.V!,
      license: f.L!,
      origin: f.o!,
      commit: f.c!,
      built: Number(f.t),
    }));
  return { packages, release };
}

/**
 * An image that `untainer build` wrote from an Alpine-based OCI image: its README lists every
 * Alpine package in it with its license and build recipe, and what else the image holds.
 *
 * @param arg - `dir` or `dir:path`.
 * @returns What it puts into the repository and its release.
 * @throws {Error} When the image has no OCI source or is not Alpine-based, or a source is missing.
 */
async function alpineEntry(arg: string): Promise<ImageEntry> {
  const [from, path = basename(from)] = arg.split(':') as [string, string?];
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8')) as {
    source?: { ref: string; digest?: string };
    layers: { digest: string; size: number; boot?: { parts: { size: number }[] } }[];
    config: { env: Record<string, string> };
  };
  if (!manifest.source?.digest) throw new Error(`${from} has no OCI source digest`);
  // the image's own layer: over a base, the last (the base's is in the directory too)
  const layer = manifest.layers.at(-1)!;
  const tag = `${path}-${layer.digest.slice(7, 19)}`;
  const { packages, release } = await alpinePackages(manifest.source.ref, manifest.source.digest);
  const distfiles = `https://distfiles.alpinelinux.org/distfiles/v${release.split('.').slice(0, 2).join('.')}`;
  const recipes = new Map<string, { commit: string; licenses: Set<string>; packages: string[] }>();
  for (const pkg of packages) {
    const key = `${pkg.origin}@${pkg.commit}`;
    const recipe = recipes.get(key) ?? { commit: pkg.commit, licenses: new Set(), packages: [] };
    recipe.licenses.add(pkg.license);
    recipe.packages.push(`${pkg.name} ${pkg.version}`);
    recipes.set(key, recipe);
  }
  const rows: string[] = [];
  const licenses: string[] = [];
  const assets: ReleaseAsset[] = [];
  for (const [key, recipe] of recipes) {
    const origin = key.split('@')[0]!;
    // a recipe is in main or community
    let found: Awaited<ReturnType<typeof recipeSources>> | undefined;
    let dir = '';
    for (const repo of ['main', 'community']) {
      try {
        found = await recipeSources(`${repo}/${origin}`, recipe.commit, distfiles);
        dir = `${repo}/${origin}`;
        break;
      } catch {
        // not in this repository
      }
    }
    if (!found) throw new Error(`no recipe for ${origin} at ${recipe.commit}`);
    const license = [...recipe.licenses].join('; ');
    rows.push(
      `| ${recipe.packages.map((p) => `\`${p}\``).join(', ')} | ${license} | [aports ${dir} @ ${recipe.commit.slice(0, 12)}](https://gitlab.alpinelinux.org/alpine/aports/-/tree/${recipe.commit}/${dir}) |`,
    );
    const archives = [...found.archives];
    const texts = archives.length ? await findLicenseTexts(archives[0]![0], archives[0]![1]) : [];
    licenses.push(
      [
        `${'='.repeat(78)}\n${recipe.packages.join(', ')}\nLicense: ${license}\nFrom: ${archives[0]?.[0] ?? 'the recipe itself (no upstream archive)'} (Alpine ${dir} at ${recipe.commit})\n${'='.repeat(78)}`,
        ...(texts.length
          ? texts.map((t) => `--- ${t.path} ---\n\n${t.text.trimEnd()}\n`)
          : ['(no license file in the upstream archive; the recipe names the license)\n']),
      ].join('\n\n'),
    );
    if (/GPL/.test(license)) {
      assets.push(...recipeAssets(dir, recipe.commit, found, recipe.packages.join(', ')));
    }
  }
  const env = manifest.config.env;
  const other = [
    env.NODE_VERSION
      ? `| Node.js ${env.NODE_VERSION} (\`/usr/local/bin/node\`, npm, corepack) | MIT, with the licenses of its bundled dependencies in its own LICENSE file | built by the image from https://nodejs.org/dist/v${env.NODE_VERSION}/node-v${env.NODE_VERSION}.tar.xz |`
      : '',
    env.YARN_VERSION
      ? `| Yarn ${env.YARN_VERSION} (\`/opt/yarn-v${env.YARN_VERSION}\`) | BSD-2-Clause | https://github.com/yarnpkg/yarn/releases/tag/v${env.YARN_VERSION} |`
      : '',
  ].filter(Boolean);
  const boot = layer.boot
    ? ` Its boot bundle (\`boot/\`, ${layer.boot.parts.length} parts, ${layer.boot.parts.reduce((s, p) => s + p.size, 0)} bytes) holds the chunks a start of the image reads, in the order it reads them.`
    : '';
  return {
    path,
    from,
    tag,
    assets,
    built: Math.max(...packages.map((p) => p.built)),
    message: `feat: add ${path} image`,
    licenses: `License texts of the Alpine packages in ${path}.\n\n${licenses.join('\n\n')}\n`,
    readme: `# ${path}

\`${manifest.source.ref}\` at \`${manifest.source.digest}\` (linux/arm64), as \`untainer build\` made it:
tag \`${tag}\`, layer \`${layer.digest}\` (${layer.size} bytes uncompressed).${boot} Used for
measurements on a real network and by untainer's site, not as a product: the official image,
unchanged.

## Alpine packages (Alpine ${release}, aarch64, unmodified)

| Packages | License | Build recipe |
| --- | --- | --- |
${rows.join('\n')}
${other.length ? `\n## Not from Alpine\n\n| What | License | Source |\n| --- | --- | --- |\n${other.join('\n')}\n` : ''}
The license texts of the Alpine packages are in \`LICENSES.txt\`.

${sourcesSection(tag, assets)}`,
  };
}

/**
 * The size of a directory tree.
 *
 * @param dir - The directory.
 * @param skip - A directory name not to go into (such as `.git`).
 * @returns Bytes, number of files, and the largest file.
 */
function usage(dir: string, skip?: string): { bytes: number; files: number; largest: number } {
  let bytes = 0;
  let files = 0;
  let largest = 0;
  for (const entry of readdirSync(dir, { recursive: true })) {
    const name = String(entry);
    if (skip && (name === skip || name.startsWith(`${skip}/`))) continue;
    const info = statSync(join(dir, name));
    if (info.isFile()) {
      bytes += info.size;
      files++;
      largest = Math.max(largest, info.size);
    }
  }
  return { bytes, files, largest };
}

/**
 * Commit the images to a clone of the repository, show what the repository and the releases
 * would hold, and with `push` push the commits and tags and create or complete the releases.
 *
 * @param url - The repository.
 * @param images - The images.
 * @param doPush - Push; else a dry run.
 * @returns A promise that settles once done.
 * @throws {Error} When git or gh fails, or a release would get two files of the same name.
 */
async function publish(url: string, images: ImageEntry[], doPush: boolean): Promise<void> {
  const clone = mkdtempSync(join(tmpdir(), 'untainer-images-'));
  const files = mkdtempSync(join(tmpdir(), 'untainer-releases-'));
  const commitEnv: Record<string, string> = {};
  // the commits carry the identity of the repository this runs in (its own git config), not the
  // global one: the clone has none of its own
  const identity: Record<string, string> = {};
  for (const [key, vars] of [
    ['user.name', ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']],
    ['user.email', ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']],
  ] as const) {
    const value = execFileSync('git', ['config', key], { encoding: 'utf8' }).trim();
    for (const name of vars) identity[name] = value;
  }
  /**
   * Run git in the clone, with fixed dates for a commit.
   *
   * @param gitArgs - git's arguments.
   * @returns Its standard output, trimmed.
   * @throws {Error} When git fails.
   */
  const git = (...gitArgs: string[]) =>
    execFileSync('git', ['-C', clone, ...gitArgs], {
      encoding: 'utf8',
      env: { ...process.env, ...identity, ...commitEnv },
      maxBuffer: 1 << 26,
    }).trim();
  /**
   * The bytes of every object reachable from the repository's history, once, as stored.
   *
   * @returns Bytes.
   */
  const historyBytes = () => {
    const objects = git('rev-list', '--objects', '--all')
      .split('\n')
      .map((l) => l.split(' ')[0])
      .join('\n');
    return execFileSync('git', ['-C', clone, 'cat-file', '--batch-check=%(objectsize:disk)'], {
      input: `${objects}\n`,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    })
      .trim()
      .split('\n')
      .reduce((sum, n) => sum + Number(n), 0);
  };
  try {
    execFileSync('git', ['clone', '--quiet', url, clone], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const before = historyBytes();
    const tagged: string[] = [];
    for (const image of images) {
      // the sources of earlier images were committed at the top; they now go to releases
      rmSync(join(clone, 'sources'), { recursive: true, force: true });
      rmSync(join(clone, 'LICENSES.txt'), { force: true });
      const existed = existsSync(join(clone, image.path, 'manifest.json'));
      rmSync(join(clone, image.path), { recursive: true, force: true });
      cpSync(image.from, join(clone, image.path), { recursive: true });
      writeFileSync(join(clone, image.path, 'README.md'), image.readme);
      writeFileSync(join(clone, image.path, 'LICENSES.txt'), image.licenses);
      // GitHub Pages serves the repository too (gh-pages:): as it is, without Jekyll
      writeFileSync(join(clone, '.nojekyll'), '');
      const listed = readdirSync(clone)
        .filter((d) => existsSync(join(clone, d, 'manifest.json')))
        .sort()
        .map((d) => `- [\`${d}/\`](${d}/README.md)`);
      writeFileSync(
        join(clone, 'README.md'),
        `# untainer test images

Micro-images that untainer's tests and site run straight from this repository, by reference
(\`gh:<owner>/<repo>/<path>#<tag>\`, \`jsdelivr:<owner>/<repo>/<path>#<tag>\`). They are test
fixtures, not products, and are replaced when the recipe changes. Pin a tag; \`main\` moves.

**Published tags are immutable.** A tag (\`<image>-<first 12 of its layer digest>\`) is never moved
and never deleted, with its release, so that every reference pinned to it keeps working. A new
version of an image is a new tag.

Each image's README lists its packages and their licenses, its license texts are next to it
(\`LICENSES.txt\`), and the corresponding source of its GPL and LGPL code is attached to the GitHub
release of its tag, not committed, so that the repository stays small.

${listed.join('\n')}

\`tools/publish-test-image.ts\` in the untainer repository writes this repository's content.
`,
      );
      const names = new Set<string>();
      mkdirSync(join(files, image.tag), { recursive: true });
      for (const asset of image.assets) {
        if (names.has(asset.name)) throw new Error(`${image.tag}: two release files ${asset.name}`);
        names.add(asset.name);
        writeFileSync(join(files, image.tag, asset.name), asset.data);
      }
      commitEnv.GIT_AUTHOR_DATE = `${image.built} +0000`;
      commitEnv.GIT_COMMITTER_DATE = `${image.built} +0000`;
      const kept = git('tag', '--list', image.tag) !== '';
      git('add', '--all');
      if (git('status', '--porcelain') === '') {
        console.log(`${image.path}: already up to date`);
      } else {
        // the same image again: only its README, its license texts and its sources' place change
        git(
          'commit',
          '--quiet',
          '-m',
          kept
            ? `docs: describe ${image.path} and move its sources to its release`
            : existed
              ? `feat: update ${image.path} image to ${image.tag}`
              : image.message,
        );
        console.log(git('log', '-1', '--format=commit %H  %ad  %s'));
        console.log(git('diff', '--shortstat', 'HEAD~1', 'HEAD'));
      }
      if (kept) {
        console.log(`tag ${image.tag} exists at ${git('rev-parse', '--short', image.tag)}: kept`);
      } else {
        git('tag', image.tag);
        tagged.push(image.tag);
        console.log(`tag ${image.tag}`);
      }
    }
    const tree = usage(clone, '.git');
    const after = historyBytes();
    console.log(
      `\nrepository: ${tree.files} files, ${(tree.bytes / 1e6).toFixed(1)} MB in the work tree, ` +
        `largest ${(tree.largest / 2 ** 20).toFixed(1)} MiB; history ${(after / 2 ** 20).toFixed(1)} MiB as stored ` +
        `(${(before / 2 ** 20).toFixed(1)} MiB before, +${((after - before) / 2 ** 20).toFixed(1)} MiB)`,
    );
    for (const image of images) {
      const total = image.assets.reduce((s, a) => s + a.data.length, 0);
      console.log(
        `\nrelease ${image.tag}: ${image.assets.length} files, ${size(total)}, largest ` +
          `${(Math.max(...image.assets.map((a) => a.data.length)) / 2 ** 20).toFixed(1)} MiB`,
      );
      for (const a of image.assets) {
        console.log(`  ${size(a.data.length).padStart(9)}  ${a.name}  (${a.of})`);
      }
    }
    if (!doPush) {
      console.log('\ndry run: nothing pushed (add --push)');
      return;
    }
    git('push', '--quiet', 'origin', 'HEAD:refs/heads/main');
    for (const tag of tagged) git('push', '--quiet', 'origin', tag);
    for (const image of images) {
      const assets = image.assets.map((a) => join(files, image.tag, a.name));
      /**
       * Run gh against the repository.
       *
       * @param ghArgs - gh's arguments.
       * @returns Its standard output.
       * @throws {Error} When gh fails.
       */
      const gh = (...ghArgs: string[]) =>
        execFileSync('gh', [...ghArgs, '--repo', slug], { encoding: 'utf8' });
      let exists = true;
      try {
        gh('release', 'view', image.tag, '--json', 'tagName');
      } catch {
        exists = false;
      }
      if (exists) {
        gh('release', 'upload', image.tag, ...assets, '--clobber');
      } else {
        gh(
          'release',
          'create',
          image.tag,
          ...assets,
          '--verify-tag',
          '--title',
          image.tag,
          '--notes',
          `The corresponding source of the GPL and LGPL code in \`${image.path}/\` at this tag. ` +
            `Which file belongs to which package: \`${image.path}/README.md\`.`,
        );
      }
      console.log(`release ${image.tag}: ${assets.length} files`);
    }
    console.log('pushed');
  } finally {
    rmSync(clone, { recursive: true, force: true });
    rmSync(files, { recursive: true, force: true });
  }
}
