// Put the test image `hello` into a separate repository of test images, so that tests can run an
// image straight from GitHub (`gh:owner/repo/hello#<tag>`). Images never go into this repository:
// binary chunks would stay in its history for good.
//
//   node tools/publish-test-image.ts <git remote> [path]          dry run: commit in a clone, show it
//   node tools/publish-test-image.ts <git remote> [path] --push   also push the commit and its tag
//
// The commit carries the image, a README that says where every file of the image comes from, the
// license texts (LICENSES.txt) and, for the GPL code in it (BusyBox), its corresponding source
// (sources/). It is tagged `hello-<first 12 of the layer digest>`, so a reference can be pinned.
// The commit's date is the newest build date of the image's packages, so the same image and the
// same parent give the same commit hash.
import { execFileSync } from 'node:child_process';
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
import { join } from 'node:path';
import { defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { packageBytes } from '../packages/untainer/src/build/toolbox.ts';
import type { ToolboxPackage } from '../packages/untainer/src/types/toolbox.ts';
import {
  BUSYBOX_EXTRAS,
  BUSYBOX_STATIC,
  helloImageDir,
  MUSL,
} from '../packages/untainer/test/support/images.ts';
import { ALPINE, LICENSE_FILES, licenseTexts, pkginfo, recipeSources } from './alpine-sources.ts';

const [remote, path = 'hello'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const push = process.argv.includes('--push');
if (!remote) {
  console.error('usage: node tools/publish-test-image.ts <git remote> [path] [--push]');
  process.exit(1);
}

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
