// What a page's bundler meets when it follows the browser entry: no Node module, not even behind
// a dynamic import. webpack, Rspack and esbuild fail on one, Rollup leaves it in the output.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, test } from 'vite-plus/test';

const src = join(import.meta.dirname, '../src');

/**
 * Follow a module's imports through the sources, static and dynamic ones, types left out.
 *
 * @param file - The module.
 * @param seen - The modules met so far.
 * @param packages - The packages (and Node modules) met so far.
 * @returns Nothing: `seen` and `packages` grow.
 */
function follow(file: string, seen: Set<string>, packages: Set<string>): void {
  if (seen.has(file)) return;
  seen.add(file);
  const code = readFileSync(file, 'utf8').replaceAll(/^(?:import|export) type [^;]*;/gm, '');
  // a name in a variable counts too: a bundler puts it back into the import
  for (const [, name] of code.matchAll(/(?:from|import|import\(|=)\s*'([^'\n]+)'/g)) {
    if (/^\.\.?\/.*\.ts$/.test(name!)) follow(join(dirname(file), name!), seen, packages);
    else if (/^(?:node:|unkernel|yaml|zstddec)/.test(name!)) packages.add(name!);
  }
}

test.each(['web.ts', 'web/decoder-worker.ts', 'web/sw.ts'])(
  '%s reaches nothing that only Node has',
  (entry) => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    follow(join(src, entry), seen, packages);
    expect([...packages].filter((name) => name !== 'unkernel' && name !== 'zstddec')).toEqual([]);
    if (entry === 'web.ts') expect(seen).toContain(join(src, 'runtime/vm.ts'));
  },
);

test('the walk finds what the Node entry reaches', () => {
  const packages = new Set<string>();
  follow(join(src, 'node.ts'), new Set(), packages);
  expect(packages).toContain('unkernel/node');
  expect(packages).toContain('node:fs');
});
