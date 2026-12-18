// The guides' code is the code that runs: every named code block (```ts [name]) of the guides and
// the README is a file under examples/, byte for byte. guides.e2e.test.ts runs those files. A
// named shell block is not a file: its name is a tab's label (the install command of each package
// manager).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';

const root = join(import.meta.dirname, '..');

/** Each page, and the directories its named blocks live in. */
const PAGES: Record<string, string[]> = {
  'docs/1.guide/1.index.md': ['examples/guides/getting-started'],
  'docs/3.guides/2.postgres-in-the-browser.md': ['examples/guides/postgres-in-the-browser'],
  'docs/3.guides/3.vitest.md': ['examples/guides/vitest'],
  'docs/3.guides/4.hosting.md': ['examples/guides/hosting'],
  'docs/3.guides/5.compose.md': ['examples/compose', 'examples/guides/compose'],
  'docs/3.guides/7.internet-in-the-browser.md': ['examples/guides/internet-in-the-browser'],
  'README.md': ['examples/guides/readme'],
};

test.each(Object.entries(PAGES))(
  '%s: every named block is a file of the examples, as it is',
  (page, dirs) => {
    const md = readFileSync(join(root, page), 'utf8');
    const blocks = [...md.matchAll(/```(?!sh )\w+ \[([^\]]+)\]\n([\s\S]*?)```/g)];
    expect(blocks.length).toBeGreaterThan(0);
    for (const [, name, code] of blocks) {
      const file = dirs.map((d) => join(root, d, name!)).find((f) => existsSync(f));
      expect([page, name, file ? 'found' : 'missing']).toEqual([page, name, 'found']);
      expect([name, code]).toEqual([name, readFileSync(file!, 'utf8')]);
    }
  },
);

test('every TypeScript block of a guide that is meant to run has a name', () => {
  // the blocks without one are fragments: a skeleton, a line of a longer file
  const unnamed = Object.keys(PAGES).flatMap((page) =>
    [...readFileSync(join(root, page), 'utf8').matchAll(/```ts\n([\s\S]*?)```/g)].map(
      (m) => `${page}: ${m[1]!.split('\n')[0]}`,
    ),
  );
  expect(unnamed).toEqual([]);
});
