// The landing's demo in the built site, in Chrome (headless): built without an image it only
// plays the recording; built with one, every failure to download the image ends in the recording
// with a line that says why, never in an error, and a live run then takes the visitor's commands.
// Builds the site itself (twice).
//   cd site && pnpm test
// The cases that run the VM need the demo's image in docs/public/images/node-24-alpine/
// (docs/scripts/demo-image.ts); without it they are skipped. SITE_BROWSER=chromium uses
// Playwright's Chromium instead of Chrome.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { serveDirectory } from '../../src/cli/serve.ts';

const site = new URL('../', import.meta.url).pathname;
const IMAGE = '/images/node-24-alpine/';
const hasImage = existsSync(`${site}public${IMAGE}manifest.json`);
/** A phone, where the demo waits for a tap (on a large screen with a mouse it starts by itself). */
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true };

/**
 * Build the site.
 *
 * @param image - VITE_DEMO_IMAGE, or undefined for none.
 * @returns Nothing.
 * @throws {Error} When the build fails.
 */
function build(image: string | undefined): void {
  const env = { ...process.env };
  delete env.VITE_DEMO_IMAGE;
  // node --test marks its children; a build that inherits the mark does not build
  delete env.NODE_TEST_CONTEXT;
  if (image) env.VITE_DEMO_IMAGE = image;
  rmSync(`${site}.output`, { recursive: true, force: true });
  execFileSync('pnpm', ['build'], { cwd: site, env, stdio: 'ignore' });
  if (!existsSync(`${site}.output/public/index.html`)) throw new Error('the site did not build');
}

/**
 * Serve the built site and open Chrome on it.
 *
 * @returns The browser, the site's address, and a function that closes both.
 */
async function start(): Promise<{ browser: Browser; base: string; close: () => Promise<void> }> {
  const server = await serveDirectory(`${site}.output/public/`, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Chrome by default; SITE_BROWSER=chromium takes Playwright's own (in its Docker image)
  const browser = await chromium.launch({
    ...(process.env.SITE_BROWSER === 'chromium' ? {} : { channel: 'chrome' }),
    headless: true,
  });
  return {
    browser,
    base,
    close: async () => {
      await browser.close();
      server.close();
    },
  };
}

/**
 * The demo's terminal, read once the recording or the run has finished.
 *
 * @param page - The page.
 * @returns Its tag, notice, output and error lines.
 */
async function finished(
  page: Page,
): Promise<{ tag: string; notice: string; output: string; errors: number }> {
  await page.waitForSelector('.terminal .output', { timeout: 120_000 });
  const terminal = page.locator('.terminal');
  /**
   * The text of the first element in the terminal that matches.
   *
   * @param selector - A CSS selector.
   * @returns Its text, or an empty string when there is none.
   */
  const text = async (selector: string) =>
    (await terminal.locator(selector).count())
      ? await terminal.locator(selector).first().innerText()
      : '';
  return {
    tag: (await text('.tag')).toLowerCase(),
    notice: await text('.notice'),
    output: await text('.output'),
    errors: await terminal.locator('.error').count(),
  };
}

/**
 * Type a command at the demo's prompt and wait until it has ended.
 *
 * @param page - The page, with the VM up.
 * @param text - The command.
 * @returns What it printed and the note under it.
 */
async function type(page: Page, text: string): Promise<{ result: string; info: string }> {
  const terminal = page.locator('.terminal');
  const before = await terminal.locator('.info').count();
  await terminal.locator('.prompt input').fill(text);
  await terminal.locator('.prompt input').press('Enter');
  await page.waitForFunction(
    (n) => document.querySelectorAll('.terminal .info').length > n,
    before,
    { timeout: 60_000 },
  );
  return {
    result: (await terminal.locator('.result').count())
      ? await terminal.locator('.result').last().innerText()
      : '',
    info: await terminal.locator('.info').last().innerText(),
  };
}

/**
 * Whether the demo's prompt takes commands.
 *
 * @param page - The page.
 * @returns True when it does.
 */
async function promptOn(page: Page): Promise<boolean> {
  return !(await page.locator('.terminal .prompt input').isDisabled());
}

void describe('without an image', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    build(undefined);
    ctx = await start();
  });
  after(() => ctx.close());

  void test('offers only the recording, and plays it', async () => {
    const page = await ctx.browser.newPage(PHONE);
    await page.goto(`${ctx.base}/`, { waitUntil: 'networkidle' });
    assert.equal(await page.getByRole('button', { name: /Run it here/ }).count(), 0);
    assert.match(await page.locator('.terminal .note').innerText(), /A recording of a real run/);
    await page.getByRole('button', { name: 'Replay a recording' }).click();
    const end = await finished(page);
    assert.equal(end.tag, 'recording');
    assert.equal(end.notice, '');
    assert.match(end.output, /hello from node v24/);
    assert.equal(end.errors, 0);
    // a recording takes no commands
    assert.equal(await promptOn(page), false);
    assert.ok(await page.locator('.terminal .try button').first().isDisabled());
  });
});

void describe('with an image', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    build(IMAGE);
    ctx = await start();
  });
  after(() => ctx.close());

  /**
   * Open the page, answer some of the image's requests with an error, and start a live run.
   *
   * @param failing - A pattern of the image's paths that fail, and the status they get.
   * @returns The finished terminal, and whether its prompt takes commands.
   */
  async function runWith(failing?: { path: RegExp; status: number }) {
    const page = await ctx.browser.newPage(PHONE);
    if (failing) {
      await page.route(
        (url) => url.pathname.startsWith(IMAGE) && failing.path.test(url.pathname),
        (route) => route.fulfill({ status: failing.status, body: 'no' }),
      );
    }
    await page.goto(`${ctx.base}/`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Run it here/ }).click();
    const end = await finished(page);
    const prompt = await promptOn(page);
    await page.close();
    return { ...end, prompt };
  }

  void test('a missing image (its manifest answers 404) plays the recording and says why', async () => {
    const end = await runWith({ path: /manifest\.json$/, status: 404 });
    assert.equal(end.tag, 'recording');
    assert.match(
      end.notice,
      /^The image could not be downloaded \(.*404.*\)\. This is a recording/,
    );
    assert.match(end.output, /hello from node v24/);
    assert.equal(end.errors, 0);
    assert.equal(end.prompt, false);
  });

  void test(
    'chunks that fail to download mid-run play the recording and say why',
    { skip: !hasImage && 'no demo image in docs/public/images/' },
    async () => {
      const end = await runWith({ path: /\/(boot|chunks)\//, status: 500 });
      assert.equal(end.tag, 'recording');
      assert.match(end.notice, /^The image could not be downloaded \(.*500.*\)/);
      assert.match(end.output, /hello from node v24/);
      assert.equal(end.errors, 0);
    },
  );

  void test(
    'with the image there, it runs live and then takes commands',
    { skip: !hasImage && 'no demo image in docs/public/images/' },
    async () => {
      const page = await ctx.browser.newPage(PHONE);
      await page.goto(`${ctx.base}/`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: /Run it here/ }).click();
      const end = await finished(page);
      assert.equal(end.tag, 'live, in this tab');
      assert.equal(end.notice, '');
      assert.match(end.output, /hello from node v24\.\d+\.\d+ in this tab/);
      assert.equal(end.errors, 0);
      await page.waitForFunction(
        () => !(document.querySelector('.terminal .prompt input') as HTMLInputElement).disabled,
      );

      // a command runs in the container, with what it read of the image under it
      const uname = await type(page, 'uname -m && cat /etc/alpine-release');
      assert.match(uname.result, /^aarch64\n3\.\d+/);
      assert.match(uname.info, /^\d+ ms · no new chunks$/);
      const missing = await type(page, 'no-such-command');
      assert.equal(missing.result, 'sh: no-such-command: not found');
      assert.match(missing.info, /^exit 127 · /);

      // a suggestion: curl is the page's own, through container.fetch
      const infos = await page.locator('.terminal .info').count();
      await page.locator('.terminal .try button', { hasText: 'curl localhost:3000/hello' }).tap();
      await page.waitForFunction(
        (n) => document.querySelectorAll('.terminal .info').length > n,
        infos,
      );
      assert.match(
        await page.locator('.terminal .result').last().innerText(),
        /^node v24\.\d+\.\d+ got GET \/hello at [\d:.]+ UTC, in this tab$/,
      );

      // npm reads chunks the start did not: they are counted apart
      const npm = await type(page, 'npm -v');
      assert.match(npm.result, /^\d+\.\d+\.\d+$/);
      assert.match(npm.info, /\+\d+ chunks, [\d.]+ MB$/);
      assert.match(
        await page.locator('.terminal .status').innerText(),
        /^\d+ to start \+ \d+ for your commands, of \d+ chunks/,
      );

      // a command that does not end is stopped by Stop, and the VM goes on
      await page.locator('.terminal .prompt input').fill('sleep 60');
      await page.locator('.terminal .prompt input').press('Enter');
      await page.getByRole('button', { name: 'Stop' }).click();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.terminal .info')].some((e) => e.textContent === '^C'),
      );
      assert.match((await type(page, 'echo still here')).result, /^still here$/);

      // a new run starts from a clean terminal, with a VM that takes commands again
      await page.getByRole('button', { name: /Run again/ }).click();
      await page.waitForFunction(() => !document.querySelector('.terminal .input'));
      await finished(page);
      await page.waitForFunction(
        () => !(document.querySelector('.terminal .prompt input') as HTMLInputElement).disabled,
      );
      assert.match((await type(page, 'echo again')).result, /^again$/);
      assert.equal(await page.locator('.terminal .error').count(), 0);
      await page.close();
    },
  );

  void test(
    'a suggestion picked before a run starts the run and then runs it',
    { skip: !hasImage && 'no demo image in docs/public/images/' },
    async () => {
      const page = await ctx.browser.newPage(PHONE);
      await page.goto(`${ctx.base}/`, { waitUntil: 'networkidle' });
      await page.locator('.terminal .try button', { hasText: 'uname -a' }).tap();
      await page.waitForSelector('.terminal .result', { timeout: 120_000 });
      assert.match(await page.locator('.terminal .result').innerText(), /^Linux /);
      assert.match(await page.locator('.terminal .input').innerText(), /uname -a/);
      await page.close();
    },
  );
});

void describe('with a reference to a published image', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    build('jsdelivr:owner/images/node-24-alpine#node-24-alpine-000000000000');
    ctx = await start();
  });
  after(() => ctx.close());

  void test('an image the CDN does not have plays the recording and says why', async () => {
    const page = await ctx.browser.newPage(PHONE);
    const asked: string[] = [];
    await page.route(
      (url) => url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'api.github.com',
      (route) => {
        asked.push(route.request().url());
        return route.fulfill({ status: 404, body: 'not found' });
      },
    );
    await page.goto(`${ctx.base}/`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Run it here/ }).tap();
    const end = await finished(page);
    await page.close();
    assert.equal(end.tag, 'recording');
    assert.match(
      end.notice,
      /^The image could not be downloaded \(.*404.*\)\. This is a recording/,
    );
    assert.equal(end.errors, 0);
    assert.ok(
      asked.includes(
        'https://cdn.jsdelivr.net/gh/owner/images@node-24-alpine-000000000000/node-24-alpine/manifest.json',
      ),
    );
  });
});
