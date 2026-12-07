// Refuse a deploy whose site would carry another untainer than the repository's: the site takes
// the package as `file:..`, which pnpm copies into docs/node_modules when it installs, so a copy
// installed before the last `vp pack` (or before the last commit) stays as it was. Checks that the
// copy has the repository's version, that its dist/ is the repository's dist/ byte for byte, and
// that dist/ is not older than the last commit. Exits 1 with what to run when one fails.
//   node docs/scripts/check-package.ts      (`pnpm run deploy` runs it first)
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const site = new URL('../', import.meta.url).pathname;
const repo = join(site, '..');
const copy = join(site, 'node_modules/untainer');
const problems: string[] = [];

/**
 * The `version` of a package.json.
 *
 * @param dir - The package's directory.
 * @returns The version, or undefined when there is no package.json.
 */
function version(dir: string): string | undefined {
  const file = join(dir, 'package.json');
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version
    : undefined;
}

/**
 * Every file below a directory, as paths relative to it, sorted.
 *
 * @param dir - The directory.
 * @returns The paths; none when the directory does not exist.
 */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => statSync(join(dir, f)).isFile())
    .sort();
}

const want = version(repo);
const have = version(copy);
if (have !== want) {
  problems.push(`docs/node_modules/untainer is ${have ?? 'missing'}, the repository is ${want}`);
}
const dist = files(join(repo, 'dist'));
const copied = files(join(copy, 'dist'));
if (dist.length === 0) {
  problems.push('the repository has no dist/');
} else {
  const commit = Number(execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: repo })) * 1000;
  const newest = Math.max(...dist.map((f) => statSync(join(repo, 'dist', f)).mtimeMs));
  if (newest < commit) problems.push('dist/ is older than the last commit');
  const same =
    copied.length === dist.length &&
    dist.every(
      (f, i) =>
        copied[i] === f &&
        readFileSync(join(repo, 'dist', f)).equals(readFileSync(join(copy, 'dist', f))),
    );
  if (!same) problems.push("docs/node_modules/untainer/dist is not the repository's dist/");
}
if (problems.length > 0) {
  console.error(`no deploy: ${problems.join('; ')}. Build and install the package first:`);
  console.error('  pnpm exec vp pack && (cd docs && pnpm install --frozen-lockfile --force)');
  process.exit(1);
}
console.log(`untainer ${want} in docs/node_modules, its dist/ as built from the last commit`);
