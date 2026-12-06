// Build the site with the demo's image in it, served from the site's own origin: one step for a
// deploy. Copies what the runtime reads of an image directory (manifest.json, layers/, chunks/,
// boot/) to public/images/node-24-alpine/, builds the site with VITE_DEMO_IMAGE pointing there,
// adds what scripts/after-build.ts writes (sitemap, robots.txt, the pages' cards),
// and prints how many files the deploy has and its largest, which static hosts limit.
//   cd docs && pnpm build:demo [image dir]       default: ../images/node-24-alpine-laid
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const site = new URL('../', import.meta.url).pathname;
const from = resolve(process.argv[2] ?? join(site, '../images/node-24-alpine-laid'));
if (!existsSync(join(from, 'manifest.json'))) {
  console.error(`${from} is not an image directory (no manifest.json); build it first:`);
  console.error(
    `  untainer build node:24-alpine -o images/node-24-alpine-laid --probe http:3000/ -- node -e "<a server on 3000>"`,
  );
  process.exit(1);
}
const to = join(site, 'public/images/node-24-alpine');
rmSync(to, { recursive: true, force: true });
for (const part of ['manifest.json', 'layers', 'chunks', 'boot']) {
  if (existsSync(join(from, part))) cpSync(join(from, part), join(to, part), { recursive: true });
}
execFileSync('pnpm', ['build'], {
  cwd: site,
  stdio: 'inherit',
  env: { ...process.env, VITE_DEMO_IMAGE: '/images/node-24-alpine/' },
});
// the sitemap, robots.txt and the pages' cards, which a deploy should not go without
execFileSync('node', ['scripts/after-build.ts'], { cwd: site, stdio: 'inherit' });

/**
 * Every file below a directory, with its size.
 *
 * @param dir - The directory.
 * @returns Paths and sizes.
 */
function files(dir: string): Array<[string, number]> {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((f) => join(dir, f))
    .filter((f) => statSync(f).isFile())
    .map((f) => [f, statSync(f).size]);
}
const out = join(site, '.output/public');
const all = files(out);
const image = all.filter(([f]) => f.startsWith(join(out, 'images/')));
const largest = all.reduce((a, b) => (b[1] > a[1] ? b : a));
/**
 * Bytes as megabytes.
 *
 * @param n - A byte count.
 * @returns For example `12.8 MB`.
 */
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
console.log(
  `\ndeploy ${relative(process.cwd(), out)}: ${all.length} files, ${mb(all.reduce((n, [, s]) => n + s, 0))}; ` +
    `the image ${image.length} files, ${mb(image.reduce((n, [, s]) => n + s, 0))}; ` +
    `largest ${relative(out, largest[0])} (${mb(largest[1])})`,
);
