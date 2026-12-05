// Point the workspace at the newest unkernel on npm, for the nightly job that runs the tests on
// it and only reports: the catalog, the release-age exception, and the exact versions in
// packages/untainer and site. Prints the version it chose and the one it replaced.
//   node tools/unkernel-latest.ts && pnpm install --no-frozen-lockfile
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const versions = JSON.parse(
  execFileSync('npm', ['view', 'unkernel', 'versions', '--json'], { cwd: '/', encoding: 'utf8' }),
) as string[];
const newest = versions.at(-1)!;
const workspace = join(root, 'pnpm-workspace.yaml');
const yaml = readFileSync(workspace, 'utf8');
const pinned = /^ {2}unkernel: (\S+)$/m.exec(yaml)?.[1];
writeFileSync(
  workspace,
  yaml
    .replace(/^ {2}unkernel: \S+$/m, `  unkernel: ${newest}`)
    .replace(/^ {2}- unkernel@\S+$/m, `  - unkernel@${newest}`),
);
for (const file of ['packages/untainer/package.json', 'site/package.json']) {
  const path = join(root, file);
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string>>;
  for (const key of ['dependencies', 'devDependencies']) {
    if (pkg[key]?.unkernel && pkg[key].unkernel !== 'catalog:') pkg[key].unkernel = newest;
  }
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
}
console.log(JSON.stringify({ pinned, newest }));
