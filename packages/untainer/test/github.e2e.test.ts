// The hello image straight from a repository of test images on GitHub, by reference:
// UNTAINER_GH_IMAGE=gh:owner/repo/hello#hello-<digest> pnpm test:e2e. Skipped without it.
// `tools/publish-test-image.ts` puts the image there.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { createRuntime, dirStore } from '../src/node.ts';

const ref = process.env.UNTAINER_GH_IMAGE;

test.skipIf(!ref)('runs the hello image from GitHub by reference', async () => {
  const rt = await createRuntime({
    images: [ref!],
    store: dirStore(mkdtempSync(join(tmpdir(), 'untainer-gh-'))),
  });
  try {
    const web = await rt.run('hello');
    await web.ready({ timeout: 60_000 });
    expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
  } finally {
    await rt.shutdown({ timeout: 1000 });
  }
});
