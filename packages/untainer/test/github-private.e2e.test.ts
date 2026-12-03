// The hello image from a private GitHub repository, with a token (Node only):
//   UNTAINER_GH_IMAGE=gh:owner/repo/hello#hello-<digest> UNTAINER_GH_TOKEN=<token> pnpm test:e2e
// The token comes from the environment only; this test never prints or stores it.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { createRuntime, dirStore, loadImage } from '../src/node.ts';

const ref = process.env.UNTAINER_GH_IMAGE;
const token = process.env.UNTAINER_GH_TOKEN;

test.skipIf(!ref || !token)(
  'runs the hello image from a private repository with a token',
  async () => {
    // without the token the repository does not exist
    await expect(
      loadImage(ref!, { store: dirStore(mkdtempSync(join(tmpdir(), 'untainer-noauth-'))) }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ERR_IMAGE_NOT_FOUND' }));
    const rt = await createRuntime({
      images: [ref!],
      auth: { token: token! },
      store: dirStore(mkdtempSync(join(tmpdir(), 'untainer-auth-'))),
    });
    try {
      const web = await rt.run('hello');
      await web.ready({ timeout: 60_000 });
      expect(await (await web.fetch('/')).text()).toBe('hello from untainer\n');
    } finally {
      await rt.shutdown({ timeout: 1000 });
    }
  },
);
