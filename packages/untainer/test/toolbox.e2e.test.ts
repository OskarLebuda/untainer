// A build whose toolbox cannot come from Alpine's CDN: with an empty cache and every request to
// dl-cdn.alpinelinux.org failing, the pinned packages come from the toolbox release
// (TOOLBOX_MIRROR), are checked against their pins, and the build goes through.
//   pnpm test:e2e
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vite-plus/test';
import { buildFromLayers, defaultCacheDir } from '../src/build/build.ts';
import { Builder } from '../src/build/builder.ts';
import { writeTar } from '../src/build/tar.ts';
import { TOOLBOX_MIRROR, TOOLBOX_PACKAGES } from '../src/build/toolbox.ts';
import { HELLO_CONFIG, helloLayer } from './support/images.ts';

const work = mkdtempSync(join(tmpdir(), 'untainer-toolbox-'));
const realFetch = globalThis.fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
  rmSync(work, { recursive: true, force: true });
});

test('a build goes through with Alpine CDN unreachable, from the toolbox release', async () => {
  // the hello layer's own packages come from the usual cache, before the CDN goes away
  const tar = join(work, 'hello.tar');
  writeFileSync(tar, writeTar(await helloLayer(defaultCacheDir())));
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    if (url.startsWith('https://dl-cdn.alpinelinux.org/')) throw new TypeError('fetch failed');
    return realFetch(input, init);
  }) as typeof fetch;
  // an empty cache: every toolbox package has to be fetched
  const cacheDir = join(work, 'cache');
  const builder = await Builder.start({ cacheDir });
  try {
    await buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      { outDir: join(work, 'out'), cacheDir, builder },
    );
  } finally {
    await builder.close();
    globalThis.fetch = realFetch;
  }
  expect(existsSync(join(work, 'out', 'manifest.json'))).toBe(true);
  for (const pkg of TOOLBOX_PACKAGES) {
    expect(asked).toContain(
      `https://dl-cdn.alpinelinux.org/alpine/v3.24/${pkg.repo}/aarch64/${pkg.name}-${pkg.version}.apk`,
    );
    expect(asked).toContain(`${TOOLBOX_MIRROR}/${pkg.name}-${pkg.version}.apk`);
  }
});
