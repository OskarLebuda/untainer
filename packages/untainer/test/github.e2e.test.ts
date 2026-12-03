// The hello image straight from a public repository of test images on GitHub, by reference:
//   UNTAINER_GH_IMAGE=gh:owner/repo/hello#hello-<digest> UNTAINER_PUBLIC=1 pnpm test:e2e
// Pending until the repository is public (skipped without UNTAINER_PUBLIC=1).
// `tools/publish-test-image.ts` puts the image there; gh-pages: also needs GitHub Pages turned on
// for the repository.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { createRuntime, dirStore } from '../src/node.ts';

const ref = process.env.UNTAINER_GH_IMAGE;
const pending = !ref || process.env.UNTAINER_PUBLIC !== '1';
// gh:owner/repo/path#tag as the other references to the same image
const [, owner, repo, path, tag] = /^gh:([^/]+)\/([^/]+)\/([^#]+)#(.+)$/.exec(ref ?? '') ?? [];

/**
 * Run the hello image by a reference and check its page.
 *
 * @param reference - The reference.
 * @returns A promise that settles once the check passed.
 */
async function runHello(reference: string): Promise<void> {
  const rt = await createRuntime({
    images: [reference],
    store: dirStore(mkdtempSync(join(tmpdir(), 'untainer-gh-'))),
  });
  try {
    const web = await rt.run('hello');
    await web.ready({ timeout: 60_000 });
    expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
  } finally {
    await rt.shutdown({ timeout: 1000 });
  }
}

test.skipIf(pending)('gh: (public repository, raw.githubusercontent.com)', () => runHello(ref!));
test.skipIf(pending)('jsdelivr: (jsDelivr serves public repositories only)', () =>
  runHello(`jsdelivr:${owner}/${repo}/${path}#${tag}`),
);
test.skipIf(pending || process.env.UNTAINER_GH_PAGES !== '1')(
  'gh-pages: (needs GitHub Pages on)',
  () => runHello(`gh-pages:${owner}/${repo}/${path}`),
);
