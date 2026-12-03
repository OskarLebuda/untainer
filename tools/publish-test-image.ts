// Put a test image into a separate repository of test images, so that tests can run an image
// straight from GitHub (`gh:owner/repo/<path>#<tag>`). Images never go into this repository:
// binary chunks would stay in its history for good.
//
//   node tools/publish-test-image.ts <git remote> [image] [--push]
//
// image: `hello` (the default; the test image, at `hello/`) or a directory that `untainer build`
// wrote from an Alpine-based OCI image (such as dist/node-24-alpine, at `node-24-alpine/`).
// Without --push it is a dry run: the commit is made in a temporary clone and shown.
//
// The commit carries the image, a README that says where every file of the image comes from, the
// license texts (LICENSES.txt) and, for the GPL code in it (BusyBox), its corresponding source
// (sources/). It is tagged `hello-<first 12 of the layer digest>`, so a reference can be pinned.
// The commit's date is the newest build date of the image's packages, so the same image and the
// same parent give the same commit hash.
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  cpSync,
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

const [remote, imageArg = 'hello'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const push = process.argv.includes('--push');
if (!remote) {
  console.error('usage: node tools/publish-test-image.ts <git remote> [image] [--push]');
  process.exit(1);
}
if (imageArg !== 'hello') {
  await publishBuilt(remote, imageArg, push);
  process.exit(0);
}
const path = 'hello';

/** The Alpine packages the image takes files from, and which files. */
const PACKAGES: Array<{ pkg: ToolboxPackage; files: string }> = [
  { pkg: BUSYBOX_STATIC, files: '`/bin/busybox` and its applet links' },
  { pkg: BUSYBOX_EXTRAS, files: '`/bin/busybox-extras` (httpd)' },
  { pkg: MUSL, files: '`/lib/ld-musl-aarch64.so.1` (the loader busybox-extras needs)' },
];

/**
 * Run git in the clone.
 *
 * @param args - git's arguments.
 * @returns Its standard output, trimmed.
 * @throws {Error} When git fails.
 */
function git(...args: string[]): string {
  return execFileSync('git', ['-C', clone, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...gitEnv },
  }).trim();
}

/** Fixed dates for the commit, so that the same image gives the same commit hash. */
const gitEnv: Record<string, string> = {};

/**
 * The size of a directory tree.
 *
 * @param dir - The directory.
 * @returns Bytes and number of files.
 */
function usage(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  for (const entry of readdirSync(dir, { recursive: true })) {
    const info = statSync(join(dir, String(entry)));
    if (info.isFile()) {
      bytes += info.size;
      files++;
    }
  }
  return { bytes, files };
}

const image = await helloImageDir();
const manifest = JSON.parse(readFileSync(join(image, 'manifest.json'), 'utf8')) as {
  layers: { digest: string; size: number }[];
};
const digest = manifest.layers[0]!.digest;
const tag = `hello-${digest.slice(7, 19)}`;
const clone = mkdtempSync(join(tmpdir(), 'untainer-images-'));
try {
  execFileSync('git', ['clone', '--quiet', '--depth', '1', remote, clone], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  rmSync(join(clone, path), { recursive: true, force: true });
  cpSync(image, join(clone, path), { recursive: true });
  // what each package is, where its sources are, and the GPL sources themselves
  const rows: string[] = [];
  const licenses: string[] = [];
  const sources: string[] = [];
  const recipes = new Map<
    string,
    { dir: string; commit: string; license: string; packages: string[] }
  >();
  let built = 0;
  for (const { pkg, files } of PACKAGES) {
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
  mkdirSync(join(clone, 'sources'), { recursive: true });
  for (const { dir, commit, license, packages } of recipes.values()) {
    const { recipe, archives } = await recipeSources(dir, commit);
    const [archive, bytes] = [...archives][0]!;
    const origin = dir.split('/')[1]!;
    const texts = await licenseTexts(archive, bytes, LICENSE_FILES[origin]!);
    licenses.push(
      [
        `${'='.repeat(78)}\n${packages.join(', ')}\nLicense: ${license}\nFrom: ${archive} (Alpine ${dir} at ${commit})\n${'='.repeat(78)}`,
        ...LICENSE_FILES[origin]!.map((f, i) => `--- ${f} ---\n\n${texts[i]!.trimEnd()}\n`),
      ].join('\n\n'),
    );
    if (/GPL/.test(license)) {
      const recipeFile = `aports-${dir.replace('/', '-')}-${commit.slice(0, 12)}.tar.gz`;
      writeFileSync(join(clone, 'sources', recipeFile), recipe);
      for (const [name, data] of archives) writeFileSync(join(clone, 'sources', name), data);
      sources.push(
        `- ${packages.join(', ')}: \`sources/${[...archives.keys()].join('`, `sources/')}\` (upstream) and \`sources/${recipeFile}\` (Alpine's recipe and patches)`,
      );
    }
  }
  const probe = new URL('../packages/untainer/test/fixtures/probe.c', import.meta.url);
  writeFileSync(join(clone, 'sources', 'probe.c'), readFileSync(probe));
  writeFileSync(
    join(clone, 'LICENSES.txt'),
    `License texts of the Alpine packages in the images of this repository.\n\n${licenses.join('\n\n')}\n`,
  );
  writeFileSync(
    join(clone, 'README.md'),
    `# untainer test images

Micro-images that untainer's tests run straight from this repository, by reference
(\`gh:<owner>/<repo>/<path>#<tag>\`). They are test fixtures, not products: small, built from pinned
packages, and replaced when the recipe changes. Pin a tag; \`main\` moves.

## hello

\`${path}/\`, tag \`${tag}\`, layer \`${digest}\` (${manifest.layers[0]!.size} bytes uncompressed).

A static BusyBox serving a page on port 8080, a user \`app\` (uid 1000), and a small test program
three times (plain, with a file capability, setuid root). It is built by untainer's test suite
(\`helloImage()\` in \`packages/untainer/test/support/images.ts\`) from these Alpine ${ALPINE} packages for
aarch64, used unmodified:

| Files in the image | Package | License | Build recipe |
| --- | --- | --- | --- |
${rows.join('\n')}
| \`/bin/probe\`, \`/bin/probe-bind\` (with \`cap_net_bind_service\`), \`/bin/probe-suid\` (setuid root) | untainer's test program, statically linked with musl (Zig 0.16.0) | MIT (musl: MIT) | \`sources/probe.c\` |

The license texts are in \`LICENSES.txt\`. The corresponding source of the GPL code in the image
is in \`sources/\`, checked against the recipes' \`sha512sums\`:

${sources.join('\n')}

\`tools/publish-test-image.ts\` in the untainer repository writes this repository's content.
`,
  );
  // the commit's date is the newest build date of the image's packages: an input of the image,
  // not the time the script runs
  gitEnv.GIT_AUTHOR_DATE = `${built} +0000`;
  gitEnv.GIT_COMMITTER_DATE = `${built} +0000`;
  git('add', '--all');
  if (git('status', '--porcelain') === '') {
    console.log(`already up to date in ${remote}`);
  } else {
    git('commit', '--quiet', '-m', 'feat: add hello test image');
    git('tag', tag);
    const total = usage(clone);
    const gitSize = usage(join(clone, '.git'));
    console.log(
      git('show', '--stat=120', '--format=commit %H%nauthor %an%ndate %ad%n%n    %s%n', 'HEAD'),
    );
    console.log(`\ntag ${tag}`);
    console.log(
      `files ${total.files - gitSize.files}, ${((total.bytes - gitSize.bytes) / 1e6).toFixed(2)} MB in the work tree`,
    );
    console.log(`reference: gh:<owner>/<repo>/${path}#${tag}`);
    if (push) {
      git('push', '--quiet', 'origin', 'HEAD:refs/heads/main');
      git('push', '--quiet', 'origin', tag);
      console.log('pushed');
    } else {
      console.log(
        `\n--- README.md ---\n${readFileSync(join(clone, 'README.md'), 'utf8')}--- end ---`,
      );
      console.log('dry run: nothing pushed (add --push)');
    }
  }
} finally {
  rmSync(clone, { recursive: true, force: true });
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

/**
 * Read the Alpine packages installed in an OCI image and its Alpine release, from the layer tars
 * of the exact image the micro-image was built from.
 *
 * @param ref - The OCI reference.
 * @param digest - The digest it resolved to when the image was built.
 * @returns The packages, the release (such as 3.24.4), and the image's environment.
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
 * Put an image that `untainer build` wrote from an Alpine-based OCI image into the repository:
 * the image at `<name>/`, a README there that lists every Alpine package in it with its license
 * and build recipe and what else the image holds, the license texts (`<name>/LICENSES.txt`), and
 * the corresponding source of every GPL or LGPL package in `sources/`.
 *
 * @param remote - The repository.
 * @param dir - The image directory.
 * @param push - Push the commit and its tag; else a dry run.
 * @returns A promise that settles once done.
 * @throws {Error} When the image has no OCI source or is not Alpine-based, or a source is missing.
 */
async function publishBuilt(remote: string, dir: string, push: boolean): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
    name: string;
    tag?: string;
    source?: { ref: string; digest?: string };
    layers: { digest: string; size: number }[];
    config: { env: Record<string, string> };
  };
  if (!manifest.source?.digest) throw new Error(`${dir} has no OCI source digest`);
  const name = basename(dir);
  const digest = manifest.layers[0]!.digest;
  const tag = `${name}-${digest.slice(7, 19)}`;
  const { packages, release } = await alpinePackages(manifest.source.ref, manifest.source.digest);
  const distfiles = `https://distfiles.alpinelinux.org/distfiles/v${release.split('.').slice(0, 2).join('.')}`;
  const recipes = new Map<
    string,
    { dir?: string; commit: string; licenses: Set<string>; packages: string[] }
  >();
  for (const pkg of packages) {
    const key = `${pkg.origin}@${pkg.commit}`;
    const recipe = recipes.get(key) ?? { commit: pkg.commit, licenses: new Set(), packages: [] };
    recipe.licenses.add(pkg.license);
    recipe.packages.push(`${pkg.name} ${pkg.version}`);
    recipes.set(key, recipe);
  }
  const clone = mkdtempSync(join(tmpdir(), 'untainer-images-'));
  const commitEnv: Record<string, string> = {};
  /**
   * Run git in the clone, with fixed dates for the commit.
   *
   * @param args - git's arguments.
   * @returns Its standard output, trimmed.
   * @throws {Error} When git fails.
   */
  const run = (...args: string[]) =>
    execFileSync('git', ['-C', clone, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...commitEnv },
    }).trim();
  try {
    execFileSync('git', ['clone', '--quiet', remote, clone], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    rmSync(join(clone, name), { recursive: true, force: true });
    cpSync(dir, join(clone, name), { recursive: true });
    mkdirSync(join(clone, 'sources'), { recursive: true });
    const rows: string[] = [];
    const licenses: string[] = [];
    const sources: string[] = [];
    for (const [key, recipe] of recipes) {
      const origin = key.split('@')[0]!;
      // a recipe is in main or community
      let found: Awaited<ReturnType<typeof recipeSources>> | undefined;
      for (const repo of ['main', 'community']) {
        try {
          found = await recipeSources(`${repo}/${origin}`, recipe.commit, distfiles);
          recipe.dir = `${repo}/${origin}`;
          break;
        } catch {
          // not in this repository
        }
      }
      if (!found || !recipe.dir) throw new Error(`no recipe for ${origin} at ${recipe.commit}`);
      const license = [...recipe.licenses].join('; ');
      rows.push(
        `| ${recipe.packages.map((p) => `\`${p}\``).join(', ')} | ${license} | [aports ${recipe.dir} @ ${recipe.commit.slice(0, 12)}](https://gitlab.alpinelinux.org/alpine/aports/-/tree/${recipe.commit}/${recipe.dir}) |`,
      );
      const archives = [...found.archives];
      const texts = archives.length ? await findLicenseTexts(archives[0]![0], archives[0]![1]) : [];
      licenses.push(
        [
          `${'='.repeat(78)}\n${recipe.packages.join(', ')}\nLicense: ${license}\nFrom: ${archives[0]?.[0] ?? 'the recipe itself (no upstream archive)'} (Alpine ${recipe.dir} at ${recipe.commit})\n${'='.repeat(78)}`,
          ...(texts.length
            ? texts.map((t) => `--- ${t.path} ---\n\n${t.text.trimEnd()}\n`)
            : ['(no license file in the upstream archive; the recipe names the license)\n']),
        ].join('\n\n'),
      );
      if (/GPL/.test(license)) {
        const recipeFile = `aports-${recipe.dir.replace('/', '-')}-${recipe.commit.slice(0, 12)}.tar.gz`;
        writeFileSync(join(clone, 'sources', recipeFile), found.recipe);
        for (const [file, data] of archives) writeFileSync(join(clone, 'sources', file), data);
        sources.push(
          `- ${recipe.packages.join(', ')}: ${archives.map(([f]) => `\`sources/${f}\``).join(', ') || 'no upstream archive'} and \`sources/${recipeFile}\` (Alpine's recipe and patches)`,
        );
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
    writeFileSync(
      join(clone, name, 'LICENSES.txt'),
      `License texts of the Alpine packages in ${name}.\n\n${licenses.join('\n\n')}\n`,
    );
    writeFileSync(
      join(clone, name, 'README.md'),
      `# ${name}

\`${manifest.source.ref}\` at \`${manifest.source.digest}\` (linux/arm64), as \`untainer build\` made it:
tag \`${tag}\`, layer \`${digest}\` (${manifest.layers[0]!.size} bytes uncompressed). Used for measurements on a
real network, not as a product: the official image, unchanged.

## Alpine packages (Alpine ${release}, aarch64, unmodified)

| Packages | License | Build recipe |
| --- | --- | --- |
${rows.join('\n')}
${other.length ? `\n## Not from Alpine\n\n| What | License | Source |\n| --- | --- | --- |\n${other.join('\n')}\n` : ''}
The license texts of the Alpine packages are in \`LICENSES.txt\`. The corresponding source of each
GPL or LGPL package is in \`../sources/\`, checked against the recipes' \`sha512sums\`:

${sources.join('\n')}
`,
    );
    const readme = join(clone, 'README.md');
    const top = readFileSync(readme, 'utf8');
    if (!top.includes(`## ${name}`)) {
      writeFileSync(
        readme,
        `${top.trimEnd()}\n\n## ${name}\n\n\`${name}/\`, tag \`${tag}\`: \`${manifest.source.ref}\`, unchanged. Its packages, licenses and sources: \`${name}/README.md\`.\n`,
      );
    }
    const built = Math.max(...packages.map((p) => p.built));
    commitEnv.GIT_AUTHOR_DATE = `${built} +0000`;
    commitEnv.GIT_COMMITTER_DATE = `${built} +0000`;
    run('add', '--all');
    run('commit', '--quiet', '-m', `feat: add ${name} image`);
    run('tag', tag);
    console.log(
      run('show', '--stat=100', '--format=commit %H%ndate %ad%n%n    %s%n', 'HEAD')
        .split('\n')
        .slice(0, 6)
        .join('\n'),
    );
    /**
     * The bytes of a path in the clone.
     *
     * @param p - Relative to the clone.
     * @returns Its size.
     */
    const sizeOf = (p: string) => usage(join(clone, p)).bytes;
    const added = run('diff', '--shortstat', 'HEAD~1', 'HEAD');
    console.log(`\ntag ${tag}\n${added}`);
    console.log(
      `added: image ${(sizeOf(name) / 1e6).toFixed(1)} MB in ${usage(join(clone, name)).files} files; sources/ now ${(sizeOf('sources') / 1e6).toFixed(1)} MB`,
    );
    // what the repository holds: every object reachable from its history, once, as stored
    const objects = run('rev-list', '--objects', '--all')
      .split('\n')
      .map((l) => l.split(' ')[0])
      .join('\n');
    const pack =
      execFileSync('git', ['-C', clone, 'cat-file', '--batch-check=%(objectsize:disk)'], {
        input: `${objects}\n`,
        encoding: 'utf8',
        maxBuffer: 1 << 26,
      })
        .trim()
        .split('\n')
        .reduce((sum, n) => sum + Number(n), 0) / 1024;
    const largest = Math.max(
      ...readdirSync(join(clone, 'sources')).map((f) => statSync(join(clone, 'sources', f)).size),
    );
    console.log(
      `repository after the commit: work tree ${((usage(clone).bytes - usage(join(clone, '.git')).bytes) / 1e6).toFixed(1)} MB, history ${(pack / 1024).toFixed(1)} MiB as stored; largest file ${(largest / 2 ** 20).toFixed(1)} MiB (GitHub warns above 50 MiB, refuses above 100 MiB)`,
    );
    console.log(
      `\n--- ${name}/README.md ---\n${readFileSync(join(clone, name, 'README.md'), 'utf8')}--- end ---`,
    );
    if (push) {
      run('push', '--quiet', 'origin', 'HEAD:refs/heads/main');
      run('push', '--quiet', 'origin', tag);
      console.log('pushed');
    } else {
      console.log('dry run: nothing pushed (add --push)');
    }
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
}
