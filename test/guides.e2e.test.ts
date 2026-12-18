// The guides' code, run: the files under examples/ that the guides and the README show
// (guides.test.ts checks that they are the same, byte for byte). Node files run as a user runs
// them, `node file.ts` against the packed package, in a directory where the guides' `untainer
// build` commands wrote `dist/`; browser files are imported by a page in Chrome (or the browsers
// of UNTAINER_BROWSERS) with nothing but an import map for `untainer`.
//   pnpm test:e2e
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';

const root = join(import.meta.dirname, '..');
const cli = join(root, 'src/cli/index.ts');
const examples = join(root, 'examples');
const unkernelDist = dirname(fileURLToPath(import.meta.resolve('unkernel')));
// where the guides' commands run: `untainer build` writes dist/ here, `./api` is the compose API
const work = mkdtempSync(join(tmpdir(), 'untainer-guides-'));

/**
 * Run a command of a guide in the working directory, as the guide gives it.
 *
 * @param page - The guide, to check that it still gives the command.
 * @param command - The command as written there, `untainer ...` on one line.
 * @returns Nothing; it throws when the command fails.
 */
function guideCommand(page: string, command: string): void {
  const md = readFileSync(join(root, page), 'utf8').replace(/ \\\n\s*/g, ' ');
  expect(md).toContain(command);
  const args = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).slice(1);
  execFileSync(process.execPath, [cli, ...args], { cwd: work, stdio: 'inherit' });
}

/**
 * Run a file of the examples with node in the working directory, as a user would.
 *
 * @param file - Its path under examples/.
 * @returns What it printed, and its exit code.
 */
function runNode(file: string): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(examples, file)], {
      cwd: work,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.on('exit', (code) => resolve({ stdout, code }));
  });
}

let server: Server;
let origin: string;

beforeAll(async () => {
  // the package as it is published: its dist/
  execFileSync('pnpm', ['exec', 'vp', 'pack'], { cwd: root, stdio: 'inherit' });
  guideCommand('docs/1.guide/1.index.md', 'untainer build node:24-alpine');
  guideCommand(
    'docs/3.guides/2.postgres-in-the-browser.md',
    `untainer build postgres:17-alpine --probe tcp:5432 -e POSTGRES_PASSWORD=dev --profile-script "psql -U postgres -c 'select 1'"`,
  );
  symlinkSync(join(examples, 'compose/api'), join(work, 'api'));
  // a plain static server: the guides say a page needs no special headers
  const mounts: Record<string, string> = {
    pkg: root,
    unkernel: unkernelDist,
    images: join(work, 'dist'),
    examples,
  };
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
      return;
    }
    const [, top, ...rest] = url.pathname.split('/');
    const base = mounts[top!];
    const path = base && join(base, normalize(decodeURIComponent(rest.join('/'))));
    try {
      if (!path || !statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    const js = ['.mjs', '.js', '.ts'].includes(extname(path));
    res
      .writeHead(200, {
        'content-type': js
          ? 'text/javascript'
          : extname(path) === '.wasm'
            ? 'application/wasm'
            : 'application/octet-stream',
      })
      .end(readFileSync(path));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 1_800_000);

afterAll(async () => {
  await new Promise((ok) => server?.close(ok));
  rmSync(work, { recursive: true, force: true });
});

describe('Node', () => {
  test('Getting started: server.ts answers from node:24-alpine', async () => {
    expect(await runNode('guides/getting-started/server.ts')).toEqual({
      stdout: 'hello\n\n',
      code: 0,
    });
  });

  test('Getting started and the README: hello.ts and node.ts run the published hello image', async () => {
    for (const file of ['guides/getting-started/hello.ts', 'guides/readme/node.ts']) {
      expect(await runNode(file)).toEqual({ stdout: 'hello from untainer\n\n', code: 0 });
    }
  });

  test('Hosting: load.ts runs node:24-alpine from the published test images', async () => {
    const r = await runNode('guides/hosting/load.ts');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^v24\.\d+\.\d+\n/);
  });

  test('Compose: up.ts starts the API once Postgres is ready, and the API answers from it', async () => {
    const r = await runNode('guides/compose/up.ts');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("postgres: 'PostgreSQL 17");
  });

  test('Compose: examples/compose/test.ts, `untainer up` twice with the data kept', async () => {
    execFileSync(process.execPath, [join(examples, 'compose/test.ts')], { stdio: 'inherit' });
  });
});

/** The page that imports a guide's browser file: an import map for `untainer`, nothing else. */
const PAGE = `<!doctype html>
<meta charset="utf-8" />
<script type="importmap">
  { "imports": { "untainer": "/pkg/dist/web.mjs", "unkernel": "/unkernel/web.mjs" } }
</script>
<script type="module">
  window.run = async (src) => {
    try {
      await import(src);
      return { ok: true };
    } catch (error) {
      return { error: String(error?.message ?? error), code: error?.code };
    }
  };
  window.ready = true;
</script>`;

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

describe.each((process.env.UNTAINER_BROWSERS ?? 'chrome').split(','))('%s', (name) => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await launch(name);
  });

  afterAll(async () => {
    await browser?.close();
  });

  /**
   * Import a browser file of the examples in a fresh page and collect what it logged.
   *
   * @param file - Its path under examples/.
   * @returns How the import ended, its console lines, and the page's text afterwards.
   */
  async function runPage(file: string) {
    const page = await (await browser.newContext()).newPage();
    const logs: string[] = [];
    page.on('console', (m) => logs.push(m.text()));
    await page.goto(origin);
    await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready);
    const result = await page.evaluate(
      (src) => (window as unknown as { run(s: string): Promise<unknown> }).run(src),
      `/examples/${file}`,
    );
    const body = await page.evaluate(() => document.body.textContent ?? '');
    await page.context().close();
    return { result, logs, body };
  }

  test('Getting started: main.ts in a worker answers from node:24-alpine', async () => {
    const r = await runPage('guides/getting-started/main.ts');
    expect(r.result).toEqual({ ok: true });
    expect(r.logs).toContain('hi');
  });

  test('the README: browser.ts shows the published hello image', async () => {
    const r = await runPage('guides/readme/browser.ts');
    expect(r.result).toEqual({ ok: true });
    expect(r.body).toBe('hello from untainer\n');
  });

  test('Postgres in the browser: main.ts answers a query', async () => {
    const r = await runPage('guides/postgres-in-the-browser/main.ts');
    expect(r.result).toEqual({ ok: true });
    expect(r.logs.join('\n')).toMatch(/PostgreSQL 17\.\d+/);
  });

  test('The internet in a browser container: main.ts installs from npm through wisp.ts', async () => {
    // the guide's server, as it says to run it, for this page alone
    const wisp = spawn(
      process.execPath,
      [join(examples, 'guides/internet-in-the-browser/wisp.ts')],
      {
        env: { ...process.env, PAGES: origin },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    try {
      await new Promise<void>((ready, failed) => {
        wisp.stdout.once('data', () => ready());
        wisp.once('exit', (code) => failed(new Error(`wisp.ts exited with ${code}`)));
      });
      const r = await runPage('guides/internet-in-the-browser/main.ts');
      expect(r.result).toEqual({ ok: true });
      const logs = r.logs.join('\n');
      expect(logs).toMatch(/added \d+ packages?/);
      // is-odd(3), run in the container
      expect(logs).toMatch(/^true$/m);
      // example.com is not on the server's list
      expect(logs).toContain('example.com: exit code 1');
    } finally {
      wisp.kill();
    }
  });

  test('Postgres in the browser: disk.ts keeps the data directory on the persistent disk', async () => {
    expect((await runPage('guides/postgres-in-the-browser/disk.ts')).result).toEqual({ ok: true });
  });
});
