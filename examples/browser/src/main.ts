// A Node.js HTTP server from node:24-alpine, started in this tab. The image is served next to the
// page (public/images/node-24-alpine, written by `pnpm image`).
import { createRuntime, defaultChunkCache, loadImage, publishUrl } from 'untainer';
// untainer's service worker, as a file of this site (Vite copies it to assets/)
import worker from 'untainer/sw?url';

const server = `
const http = require('node:http');
http.createServer((req, res) => res.end('hello from node ' + process.version + ' in this tab\\n')).listen(3000);
`;
const log = document.querySelector<HTMLPreElement>('#log')!;
const preview = document.querySelector<HTMLIFrameElement>('#preview')!;
const button = document.querySelector<HTMLButtonElement>('#start')!;

/**
 * Add a line to the page's log.
 *
 * @param line - The text.
 * @returns Nothing.
 */
function write(line: string): void {
  log.textContent += `${line}\n`;
}

/**
 * Load a URL in the preview frame.
 *
 * @param url - The URL.
 * @returns What the frame shows, as text.
 */
function show(url: string): Promise<string> {
  return new Promise((resolve) => {
    preview.addEventListener(
      'load',
      () => resolve(preview.contentDocument?.body.textContent ?? ''),
      { once: true },
    );
    preview.src = url;
  });
}

/**
 * Boot a VM, start the server from the image, fetch its answer, and show its page in the frame.
 *
 * @returns The server's answer.
 * @throws {UntainerError} When the VM, the image or the container fails.
 */
async function start(): Promise<string> {
  const started = performance.now();
  /**
   * Time since the start, for the log.
   *
   * @returns For example `850 ms`.
   */
  const ms = () => `${Math.round(performance.now() - started)} ms`;
  // the VM runs in a worker; no special headers are needed for that
  const rt = await createRuntime({ worker: true, memoryMiB: 256 });
  write(`VM booted (${ms()}, transport: ${rt.vm.transport})`);
  const image = await loadImage(new URL('./images/node-24-alpine/', location.href).href);
  const app = await rt.run(image, { cmd: ['node', '-e', server], probe: 'http:3000/' });
  await app.ready({ timeout: 120_000 });
  const text = await (await app.fetch('/', { port: 3000 })).text();
  const { sourceChunks, sourceBytes, storeChunks } = defaultChunkCache().stats;
  write(`ready in ${ms()}`);
  write(
    `chunks: ${sourceChunks} fetched (${(sourceBytes / 1e6).toFixed(1)} MB), ${storeChunks} from this browser's storage`,
  );
  write(`> ${text.trim()}`);
  // the server's port as a URL of this origin, for the frame below
  const web = await publishUrl(app, { containerPort: 3000, worker });
  write(`frame: ${(await show(web.url)).trim()}`);
  await web.close();
  await rt.shutdown({ timeout: 1000 });
  return text;
}

button.addEventListener('click', () => {
  button.disabled = true;
  log.textContent = '';
  start()
    .then(
      (text) => Object.assign(window, { result: text }),
      (error: Error) => {
        write(`error: ${error.message}`);
        Object.assign(window, { result: `error: ${error.message}` });
      },
    )
    .finally(() => (button.disabled = false));
});

// ?isolate: register the service worker that adds COOP and COEP, and reload once under it
if (new URLSearchParams(location.search).has('isolate') && !crossOriginIsolated) {
  void navigator.serviceWorker
    .register('./coi-sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => location.reload());
}

// ?auto: start at once (the automated test)
if (new URLSearchParams(location.search).has('auto')) button.click();
