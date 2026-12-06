// The two in the same Chromium: container2wasm's browser target (convert-js.sh) and untainer's
// packed web entry, the same tasks, from opening the page to the task's line (`node`: the
// version; `postgres`: ready to accept connections after initdb): c2w's in its terminal,
// untainer's in the container's output. Each run in a fresh browser context (nothing cached),
// served from this process with COOP and COEP (which c2w's page needs; untainer's runs either way).
// untainer builds its images first, as measure.ts does. Linux in Docker (Playwright's image), not
// CI.
//   sh tools/linux-in-docker.sh 'pnpm exec vp pack && node spikes/32-c2w/measure-js.ts [runs]'
//   (reads /out/c2w/js-*)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const runs = Number(process.argv[2] ?? 3);
const out = '/out/c2w';
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
};
const tasks = [
  { name: 'node', until: /v24\.\d+\.\d+/ },
  { name: 'postgres', until: /init process complete[\s\S]*ready to accept connections/ },
];
const browser = await chromium.launch({ headless: true });

/**
 * Serve directories, cross-origin isolated, under their prefixes.
 *
 * @param mounts - Directory by first path segment; '' for the root.
 * @param extra - Pages by path.
 * @returns The origin and a way to stop it.
 */
async function serve(mounts: Record<string, string>, extra: Record<string, string> = {}) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url!, 'http://x').pathname;
    const headers = {
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    };
    if (extra[pathname]) {
      res.writeHead(200, { ...headers, 'content-type': 'text/html' }).end(extra[pathname]);
      return;
    }
    const [, top, ...rest] = pathname.split('/');
    const base = mounts[top!] ?? mounts[''];
    const sub = mounts[top!] ? rest.join('/') : pathname;
    const path = base && join(base, normalize(decodeURIComponent(sub)));
    try {
      if (!path || !statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, { ...headers, 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' })
      .end(readFileSync(path));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

// untainer: the images built as measure.ts builds them, the packed web entry, one page per run
const root = join(import.meta.dirname, '../..');
const cli = join(root, 'packages/untainer/src/cli/index.ts');
const images = '/tmp/untainer-images';
execFileSync(process.execPath, [cli, 'build', 'node:24-alpine', '-o', join(images, 'node-24-alpine')], { stdio: 'ignore' });
execFileSync(
  process.execPath,
  [cli, 'build', 'postgres:17-alpine', '-o', join(images, 'postgres-17-alpine'), '--probe', 'tcp:5432', '-e', 'POSTGRES_PASSWORD=dev'],
  { stdio: 'ignore' },
);
const UNTAINER_PAGE = `<!doctype html>
<script type="importmap">{ "imports": { "unkernel": "/unkernel/web.mjs" } }</script>
<script type="module">
  import { createRuntime, loadImage } from '/pkg/dist/web.mjs';
  window.out = '';
  window.start = async (task) => {
    const image = await loadImage('/images/' + (task === 'node' ? 'node-24-alpine' : 'postgres-17-alpine') + '/');
    const rt = await createRuntime({ worker: true, images: [image] });
    const c = await rt.run(image, task === 'node'
      ? { cmd: ['node', '-e', 'console.log(process.version)'] }
      : { env: { POSTGRES_HOST_AUTH_METHOD: 'trust' } });
    for await (const line of c.logs()) window.out += line + '\\n';
  };
</script>`;
const untainer = await serve(
  {
    pkg: join(root, 'packages/untainer'),
    unkernel: dirname(fileURLToPath(import.meta.resolve('unkernel'))),
    images,
  },
  { '/untainer.html': UNTAINER_PAGE },
);
for (const task of tasks) {
  for (let run = 1; run <= runs; run++) {
    const context = await browser.newContext();
    const page = await context.newPage();
    // what the page says goes to stderr, so a page that fails says why
    page.on('pageerror', (e) => console.error(`[page] ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && console.error(`[console] ${m.text()}`));
    page.on('requestfailed', (r) => console.error(`[request] ${r.url()} ${r.failure()?.errorText}`));
    page.on('response', (r) => r.status() >= 400 && console.error(`[response] ${r.status()} ${r.url()}`));
    const started = Date.now();
    await page.goto(`${untainer.origin}/untainer.html`);
    await page.waitForFunction(() => 'start' in window);
    void page.evaluate((t) => (window as unknown as { start(t: string): Promise<void> }).start(t), task.name).catch(() => {});
    let ended = 'timeout';
    let text = '';
    for (const deadline = started + 600_000; Date.now() < deadline; ) {
      text = await page.evaluate(() => (window as unknown as { out: string }).out);
      if (task.until.test(text)) {
        ended = 'matched';
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const last = text.trim().split('\n').at(-1)?.slice(0, 120);
    console.log(JSON.stringify({ tool: 'untainer-browser', task: task.name, run, ms: Date.now() - started, ended, last }));
    await context.close();
  }
}
untainer.close();

for (const task of tasks) {
  const dir = join(out, `js-${task.name}`);
  // postgres' browser image was not converted (convert-js.sh): nothing to measure
  if (!existsSync(join(dir, 'index.html'))) {
    console.log(JSON.stringify({ tool: 'c2w-to-js', task: task.name, skipped: 'not converted' }));
    continue;
  }
  const server = createServer((req, res) => {
    const path = join(dir, normalize(decodeURIComponent(new URL(req.url!, 'http://x').pathname)));
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
    } catch {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      })
      .end(readFileSync(path));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (let run = 1; run <= runs; run++) {
    const context = await browser.newContext();
    const page = await context.newPage();
    // a tab that crashes or a page that fails must not look like c2w's own silence
    const problems: string[] = [];
    page.on('crash', () => problems.push('crash'));
    page.on('pageerror', (e) => problems.push(`pageerror ${e.message.slice(0, 100)}`));
    page.on('console', (m) => m.type() === 'error' && problems.push(`console ${m.text().slice(0, 100)}`));
    page.on('requestfailed', (r) => problems.push(`requestfailed ${r.url().slice(-40)}`));
    const started = Date.now();
    await page.goto(`${origin}/index.html`);
    let ended = 'timeout';
    let text = '';
    let terminal = false;
    for (const deadline = started + 1_200_000; Date.now() < deadline && !problems.includes('crash'); ) {
      text = await page.evaluate(() => {
        const x = (window as unknown as { xterm?: { buffer: { active: { length: number; getLine(i: number): { translateToString(t: boolean): string } | undefined } } } }).xterm;
        if (!x) return '\u0000';
        const b = x.buffer.active;
        const lines: string[] = [];
        for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
        return lines.join('\n');
      }).catch(() => text);
      // the page's terminal exists once c2w's page has set it up
      if (text === '\u0000') text = '';
      else terminal = true;
      if (task.until.test(text)) {
        ended = 'matched';
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const last = text.trim().split('\n').at(-1)?.slice(0, 120);
    console.log(
      JSON.stringify({ tool: 'c2w-to-js', task: task.name, run, ms: Date.now() - started, ended, last, terminal, problems }),
    );
    await context.close();
  }
  server.close();
}
await browser.close();
