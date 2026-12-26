// In real browsers: `pnpm test:browser` (packs first). Browsers from UNTAINER_BROWSERS, comma
// separated: chrome (the installed Chrome), chromium, firefox, webkit (Playwright's builds);
// default chrome. Not part of `vp test`.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { buildFromLayers, defaultCacheDir } from '../src/build/build.ts';
import { Builder } from '../src/build/builder.ts';
import { writeTar } from '../src/build/tar.ts';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright-core';
import { HELLO_CONFIG, helloImageDir, helloLayer } from './support/images.ts';
import { PUBLISHED_HELLO } from './support/e2e-images.ts';
import { MARK, markedKernel } from './support/kernel.ts';
import { serveOutside } from './support/outside.ts';
import { serveForBrowser } from './support/server.ts';
import type { HelloResult, Outside, TestServer } from './support/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const unkernelDist = join(dirname(fileURLToPath(import.meta.resolve('unkernel'))));
const browsers = (process.env.UNTAINER_BROWSERS ?? 'chrome').split(',');
let server: TestServer;
let outside: Outside;
let image: string;
// the hello image built with --snapshot, for the warm start: made by this Node, for this kernel
const work = mkdtempSync(join(tmpdir(), 'untainer-browser-warm-'));
const warm = join(work, 'hello');

beforeAll(async () => {
  image = await helloImageDir();
  const tar = join(work, 'hello.tar');
  writeFileSync(tar, writeTar(await helloLayer(defaultCacheDir())));
  const builder = await Builder.start({ cacheDir: defaultCacheDir() });
  try {
    await buildFromLayers(
      { tars: [tar], name: 'hello', config: HELLO_CONFIG, source: { type: 'test', ref: 'hello' } },
      { outDir: warm, builder, probe: 'http:8080/', snapshot: true, onWarning: () => {} },
    );
  } finally {
    await builder.close();
  }
  // served at /warm/kernel.wasm: a kernel that is not the package's
  writeFileSync(join(warm, 'kernel.wasm'), markedKernel());
  outside = await serveOutside();
  server = await serveForBrowser({
    pkg: join(here, '..'),
    unkernel: unkernelDist,
    image,
    test: here,
    warm,
  });
});

afterAll(async () => {
  await server?.close();
  await outside?.close();
  rmSync(work, { recursive: true, force: true });
});

/**
 * Launch a browser by the name UNTAINER_BROWSERS uses.
 *
 * @param name - chrome, chromium, firefox or webkit.
 * @returns The browser.
 */
function launch(name: string): Promise<Browser> {
  if (name === 'chrome') return chromium.launch({ channel: 'chrome', headless: true });
  return { chromium, firefox, webkit }[name as 'chromium' | 'firefox' | 'webkit'].launch({
    headless: true,
  });
}

describe.each(browsers)('%s', (name) => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await launch(name);
    // a context of its own: a test opens a second tab in it
    page = await (await browser.newContext()).newPage();
    await page.goto(`${server.origin}/test/browser/page.html`);
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready);
  });

  afterAll(async () => {
    await browser?.close();
  });

  test('starts the hello image and answers HTTP', async () => {
    server.reset();
    const result = (await page.evaluate(() =>
      (window as unknown as { hello(): Promise<HelloResult> }).hello(),
    )) as HelloResult;
    expect(result).toEqual({ text: 'hello from untainer\n' });
    // the start reads what the build's profile read: all of it comes in the boot bundle
    expect(server.imageRequests.some((p) => p.includes('/boot/'))).toBe(true);
  });

  test("a warm start resumes the snapshot, rekeyed, on the host's clock", async () => {
    server.reset();
    type Warm = HelloResult & { cold?: string; skew?: number; random?: string };
    const one = (await page.evaluate(() =>
      (window as unknown as { warm(): Promise<unknown> }).warm(),
    )) as Warm;
    const two = (await page.evaluate(() =>
      (window as unknown as { warm(): Promise<unknown> }).warm(),
    )) as Warm;
    for (const r of [one, two]) {
      expect(r).toMatchObject({ text: 'hello from untainer\n' });
      expect(r.skew).toBeLessThan(2);
    }
    expect(server.imageRequests).toContain('/warm/snapshot.zst');
    // the kernel in the browser is the build Node made the snapshot with (32-bit memory in both)
    expect(one.cold).toBeUndefined();
    expect(two.cold).toBeUndefined();
    expect(one.random).not.toBe(two.random);
  });

  test("a second warm start fetches only the manifest; 'auto' boots, stores, then resumes", async () => {
    type Warm = HelloResult & { cold?: string; warmLines?: string[] };
    /**
     * One visit, in the page.
     *
     * @param options - warm()'s options.
     * @returns Its result.
     */
    const visit = async (options: object) =>
      (await page.evaluate(
        (o) => (window as unknown as { warm(o: object): Promise<unknown> }).warm(o),
        options,
      )) as Warm;
    // true: the first visit fetches the snapshot and keeps it; the second fetches the manifest
    expect(await visit({ mode: true })).toMatchObject({ text: 'hello from untainer\n' });
    server.reset();
    const again = await visit({ mode: true, newStore: false });
    expect(again).toMatchObject({ text: 'hello from untainer\n', warmLines: [] });
    expect(server.imageRequests).toEqual(['/warm/manifest.json']);
    // 'auto', in the browser's own store: the first visit boots, and stores the snapshot once the
    // container is ready; after a reload (a new page) the second resumes it
    const first = await visit({ mode: 'auto', persistent: true, wait: true });
    expect(first).toMatchObject({ text: 'hello from untainer\n' });
    expect(first.warmLines).toEqual([
      'warm start: the snapshot is not stored; booting, and fetching it once the container is ready',
      'warm start: the snapshot is stored for the next start',
    ]);
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready);
    server.reset();
    const second = await visit({ mode: 'auto', persistent: true });
    expect(second).toMatchObject({ text: 'hello from untainer\n', warmLines: [] });
    expect(server.imageRequests).toEqual(['/warm/manifest.json']);
  });

  test('a runtime in a worker outlives the heartbeat timeout: the guard reaches the page', async () => {
    // the runtime takes a guest without a heartbeat for 30 s as gone
    const result = (await page.evaluate(() =>
      (window as unknown as { hello(o: object): Promise<HelloResult> }).hello({ idleMs: 35_000 }),
    )) as HelloResult;
    expect(result).toEqual({ text: 'hello from untainer\n' });
  });

  test('a second start in the same browser fetches only the manifest', async () => {
    server.reset();
    // a new cache of decompressed chunks: the chunks must come from the store
    const result = (await page.evaluate(() =>
      (window as unknown as { hello(o: object): Promise<HelloResult> }).hello({ freshCache: true }),
    )) as HelloResult;
    expect(result).toEqual({ text: 'hello from untainer\n' });
    expect(server.imageRequests).toEqual(['/image/manifest.json']);
  });

  test('after a reload, a start still fetches only the manifest', async () => {
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready);
    server.reset();
    const result = (await page.evaluate(() =>
      (window as unknown as { hello(): Promise<HelloResult> }).hello(),
    )) as HelloResult;
    expect(result).toEqual({ text: 'hello from untainer\n' });
    expect(server.imageRequests).toEqual(['/image/manifest.json']);
  });

  test('a disk volume keeps its files for a runtime after a reload, in IndexedDB', async () => {
    const disk = `test-${Date.now()}`;
    /**
     * Run a script with the disk volume in the page.
     *
     * @param options - The script, its user, and whether to try a second runtime with the disk.
     * @returns Its output and exit code, and what the second runtime got.
     */
    const onDisk = (options: { script: string; user?: string; twice?: boolean }) =>
      page.evaluate(
        (o) =>
          (
            window as unknown as {
              onDisk(o: object): Promise<{ out?: string; code?: unknown; second?: string }>;
            }
          ).onDisk(o),
        { disk, ...options },
      );
    expect(
      await onDisk({
        script: 'echo kept > /d/note && stat -c %u:%g /d/note',
        user: '2000:2000',
        twice: true,
      }),
    ).toEqual({ out: '2000:2000', code: 0, second: 'ERR_UNSUPPORTED' });
    // a new page: nothing of the first runtime is left but what IndexedDB keeps
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready);
    expect(await onDisk({ script: 'cat /d/note && stat -c %u:%g /d/note' })).toEqual({
      out: 'kept\n2000:2000',
      code: 0,
    });
  });

  test.each([
    ['in a worker', true],
    ["on the page's thread", false],
  ])(
    'a published URL serves the container to frames and to another tab (VM %s)',
    async (_, worker) => {
      const { href, direct, big, bigExpected, ...result } = (await page.evaluate(
        (o) =>
          (window as unknown as { publish(o: object): Promise<Record<string, unknown>> }).publish(
            o,
          ),
        { worker },
      )) as Record<string, unknown> & { href: string; direct: string };
      // a body of many chunks arrives whole
      expect(big).toBe(bigExpected);
      // Firefox: container.fetch() sends a POST without its body (unkernel's client takes it from
      // Request.body, which Firefox 159 does not have); a published URL has a client of its own
      if (name !== 'firefox') expect(direct).toBe('posted');
      expect(result).toEqual({
        url: expect.stringMatching(/^\/pkg\/dist\/__untainer__\/web-8080-[0-9a-z]+\/$/),
        text: 'hello from untainer\n',
        // a script the page loads by an absolute path comes from the container too
        title: 'from /app.js',
        // the container's redirect stays under the published URL
        sub: 'sub/',
        subText: 'in sub\n',
        anonymous: '',
        echo: 'posted',
        missing: 404,
        // a worker's response cannot set a cookie: the browser has none, the page keeps them
        cookie: '',
        login: 'in',
        // the cookie of /cgi-bin, then the one for every path
        session: 'from=container; session=in',
        scripted: 'from=container; session=in',
      });
      const tab = await page.context().newPage();
      try {
        await tab.goto(`${href}sub/`);
        expect(await tab.locator('body').textContent()).toBe('in sub\n');
        // another tab is in the same session, and under /sub it is sent the cookie of / alone
        await tab.goto(`${href}cgi-bin/whoami`);
        expect(await tab.locator('body').textContent()).toBe('from=container; session=in');
      } finally {
        await tab.close();
      }
      expect(
        await page.evaluate(() => (window as unknown as { logout(): Promise<string> }).logout()),
      ).toBe('from=container');
      // closed: the worker finds no page that answers for the URL
      const closed = await page.evaluate(() =>
        (window as unknown as { unpublish(): Promise<number> }).unpublish(),
      );
      expect(closed).toBe(502);
    },
  );

  test.each([
    ['in a worker', true],
    ["on the page's thread", false],
  ])('a container reaches a server outside through a wisp server (VM %s)', async (_, worker) => {
    const result = await page.evaluate(
      (o) => (window as unknown as { outside(o: object): Promise<object> }).outside(o),
      { worker, wisp: outside.wisp, port: outside.port },
    );
    expect(result).toEqual({
      hello: 'hello from outside\n',
      echo: 'posted',
      // what the wisp server refuses or cannot resolve fails in the container
      blocked: 1,
      unknown: 1,
    });
  });

  test('boots a kernel of one’s own, by a URL relative to the page', async () => {
    const version = await page.evaluate(() =>
      (window as unknown as { kernel(url: string): Promise<string> }).kernel(
        '../../warm/kernel.wasm',
      ),
    );
    expect(version).toContain(MARK);
  });

  test('refuses a token in the browser', async () => {
    const code = await page.evaluate(() =>
      (window as unknown as { refuseToken(): Promise<string> }).refuseToken(),
    );
    expect(code).toBe('ERR_UNSUPPORTED');
  });

  // over the network (the published hello, or UNTAINER_GH_IMAGE): only with UNTAINER_PUBLIC=1
  test.skipIf(process.env.UNTAINER_PUBLIC !== '1')(
    'runs the hello image by a gh: reference (public repository)',
    async () => {
      const result = (await page.evaluate(
        (ref) =>
          (
            window as unknown as { helloByReference(r: string): Promise<HelloResult> }
          ).helloByReference(ref),
        process.env.UNTAINER_GH_IMAGE ?? PUBLISHED_HELLO,
      )) as HelloResult;
      expect(result).toEqual({ text: 'hello from untainer\n' });
    },
  );

  test('a damaged chunk is ERR_CHUNK_HASH, not data', async () => {
    const manifest = JSON.parse(readFileSync(join(image, 'manifest.json'), 'utf8')) as {
      layers: { digest: string }[];
    };
    const index = JSON.parse(
      readFileSync(join(image, 'layers', `${manifest.layers[0]!.digest.slice(7)}.json`), 'utf8'),
    ) as { chunks: (string | null)[] };
    server.reset(index.chunks.find((h) => h !== null)!);
    const result = (await page.evaluate(() =>
      (window as unknown as { readLayer(): Promise<HelloResult> }).readLayer(),
    )) as HelloResult;
    server.reset();
    expect(result.code).toBe('ERR_CHUNK_HASH');
  });

  test('the browser store survives many parallel writes and reads', async () => {
    const result = await page.evaluate(() =>
      (window as unknown as { stressStore(o: object): Promise<object> }).stressStore({
        n: 400,
        size: 262144,
        rounds: 4,
      }),
    );
    console.log(`${name}: ${JSON.stringify(result)}`);
    expect(result).toMatchObject({ mismatches: 0, errors: 0, missing: 0 });
  });
});
