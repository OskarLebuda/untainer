// The landing page's demo: node:24-alpine started in this tab with untainer, or a recording of a
// real run played back. A live run stays up once its server answered: the visitor types commands
// into the container (container.exec) or asks its server (container.fetch, as `curl`), and the
// chunks those read light up too. The hero's terminal and the chunk grid both read this state.
// untainer and unkernel are imported only when a run starts, so the page itself does not carry
// them.
import type { Container, Runtime } from 'untainer';
import { reactive } from 'vue';
import chunks from '../data/node-chunks.json';

/** One thing the terminal shows. */
export interface DemoLine {
  text: string;
  /** `input` a visitor's command, `result` what it printed, `info` a note under it. */
  kind: 'step' | 'done' | 'output' | 'error' | 'input' | 'result' | 'info';
  ms?: number;
}

/** What a run records, to be played back where a run is not possible. */
export interface DemoEvent {
  /** Milliseconds since the run started. */
  t: number;
  line?: DemoLine;
  /** Chunks read for the first time. */
  chunks?: number[];
  /** Image bytes downloaded so far. */
  bytes?: number;
}

/**
 * The image the demo runs live: a reference (`jsdelivr:owner/repo/node-24-alpine#<tag>`) or a URL
 * (`/images/node-24-alpine/`, see docs/scripts/demo-image.ts), given when the site is built:
 * `VITE_DEMO_IMAGE=... pnpm build`. Without it the demo only plays its recording.
 */
export const DEMO_IMAGE: string | undefined =
  (import.meta as unknown as { env: Record<string, string | undefined> }).env.VITE_DEMO_IMAGE ||
  undefined;

// `/` answers as in the recording; any other path says what was asked and when, which a
// recording cannot know
const SERVER = `require('http').createServer((q, s) => s.end(q.url === '/' ? 'hello from node ' + process.version + ' in this tab\\n' : 'node ' + process.version + ' got ' + q.method + ' ' + q.url + ' at ' + new Date().toISOString().slice(11, 23) + ' UTC, in this tab\\n')).listen(3000)`;

/** How long a command may run before it is stopped. */
const COMMAND_TIMEOUT_MS = 60_000;
/** How long the VM stays up without a command. */
const IDLE_MS = 3 * 60_000;
/** The most a command's output shows, in bytes (the guest cuts it). */
const OUTPUT_LIMIT = 32 * 1024;
/** The most lines the terminal keeps. */
const MAX_LINES = 200;
/**
 * The command runs in a shell of its own with no stdin, and its output (both streams, in order)
 * is cut in the guest, so `yes` costs nothing. It arrives on stdin, so no quoting can break it.
 */
const WRAP = `set -o pipefail; eval "$(cat)" </dev/null 2>&1 | head -c ${OUTPUT_LIMIT}`;

/** Commands to try, one click each: some read nothing new, some read many chunks. */
export const SUGGESTIONS = ['npm -v', 'curl localhost:3000/hello', 'uname -a', 'yarn -v'];

export const demo = reactive({
  phase: 'idle' as 'idle' | 'running' | 'ready' | 'failed',
  mode: 'live' as 'live' | 'recording',
  lines: [] as DemoLine[],
  /**
   * One state per chunk: 0 never read, 1 read until the server answered, 2 read later, for the
   * visitor's commands (a plain array: Vue does not track typed arrays).
   */
  read: Array.from({ length: chunks.chunks }, () => 0),
  readCount: 0,
  bytes: 0,
  /** Chunks and bytes read until the server answered; what commands read is counted beyond. */
  startCount: 0,
  startBytes: 0,
  /** Whether commands can be typed: `off` (no VM), `idle`, or `busy` with one. */
  shell: 'off' as 'off' | 'idle' | 'busy',
  /** Why commands cannot be typed any more, once the VM has stopped. */
  ended: '',
  elapsedMs: 0,
  /** Why a recording plays instead of a live run, when one was asked for. */
  notice: '',
});

/**
 * What keeps the demo from running live here, if anything: no image given at build time, or a
 * browser without WebAssembly JSPI (unkernel's requirement).
 *
 * @returns `no-image`, `no-jspi`, or undefined when it can run.
 */
export function liveBlocker(): 'no-image' | 'no-jspi' | undefined {
  if (!DEMO_IMAGE) return 'no-image';
  const jspi =
    typeof WebAssembly === 'object' &&
    typeof (WebAssembly as { Suspending?: unknown }).Suspending === 'function';
  return jspi ? undefined : 'no-jspi';
}

/**
 * An error's message, short enough for one line.
 *
 * @param error - Anything thrown.
 * @returns Its message.
 */
function messageOf(error: unknown): string {
  // a URL as its last part and a hash as its first 12 digits, so the status fits on the line
  const text = String((error as Error)?.message ?? error)
    .replace(/https?:\/\/\S+?(?=:\s|\s|$)/g, (url) => url.split('/').pop() ?? url)
    .replace(/\b([0-9a-f]{12})[0-9a-f]{52}\b/g, '$1…');
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

/**
 * Clear the state for a new run.
 *
 * @param mode - A live run or a recording.
 * @returns Nothing.
 */
function reset(mode: 'live' | 'recording'): void {
  demo.phase = 'running';
  demo.mode = mode;
  demo.lines = [];
  demo.read = Array.from({ length: chunks.chunks }, () => 0);
  demo.readCount = 0;
  demo.bytes = 0;
  demo.elapsedMs = 0;
  demo.startCount = 0;
  demo.startBytes = 0;
  demo.notice = '';
  demo.ended = '';
}

/**
 * Apply one event to the state.
 *
 * @param event - The event.
 * @returns Nothing.
 */
function apply(event: DemoEvent): void {
  demo.elapsedMs = event.t;
  // as in the CLI, a finished step takes the place of the line that announced it
  if (event.line?.kind === 'done' && demo.lines.at(-1)?.kind === 'step') demo.lines.pop();
  if (event.line) demo.lines.push(event.line);
  if (event.chunks) markRead(event.chunks, 1, event.bytes);
  else if (event.bytes !== undefined) demo.bytes = event.bytes;
}

/**
 * Count chunks read for the first time.
 *
 * @param fresh - Their indexes.
 * @param state - 1 for the start, 2 for a visitor's command.
 * @param bytes - The image's bytes downloaded so far, if known.
 * @returns Nothing.
 */
function markRead(fresh: number[], state: 1 | 2, bytes?: number): void {
  for (const i of fresh) {
    if (!demo.read[i]) {
      demo.read[i] = state;
      demo.readCount++;
    }
  }
  if (bytes !== undefined) demo.bytes = bytes;
}

/**
 * Start node:24-alpine in this tab and show what happens, from the runtime's own events. When
 * the image cannot be downloaded (its manifest, a boot part and then its chunk, anything) or the
 * run fails otherwise, the recording plays instead, with a line that says why.
 *
 * @returns The run's events, for a recording, or undefined when the recording played instead.
 */
export async function runLive(): Promise<DemoEvent[] | undefined> {
  await endSession();
  reset('live');
  const trace: DemoEvent[] = [];
  const started = performance.now();
  /**
   * Record an event and show it.
   *
   * @param event - The event, without its time.
   * @returns Nothing.
   */
  const emit = (event: Omit<DemoEvent, 't'>) => {
    const e = { t: Math.round(performance.now() - started), ...event };
    trace.push(e);
    apply(e);
  };
  // the first download error of the image ends the run at once, not after a timeout
  let imageError: unknown;
  let failImage!: (error: unknown) => void;
  const imageFailed = new Promise<never>((_, reject) => {
    failImage = (error) => {
      imageError ??= error;
      reject(error);
    };
  });
  imageFailed.catch(() => {});
  let rt: { shutdown(options?: { timeout?: number }): Promise<void> } | undefined;
  const timer = setInterval(() => (demo.elapsedMs = Math.round(performance.now() - started)), 50);
  try {
    emit({ line: { kind: 'step', text: 'Loading untainer' } });
    let t = performance.now();
    const untainer = await import('untainer');
    const cache = untainer.createChunkCache();
    emit({
      line: { kind: 'done', text: 'Loaded untainer', ms: Math.round(performance.now() - t) },
    });
    // the manifest first: an image that is not there costs no VM; its boot bundle starts to
    // arrive while the VM boots
    emit({ line: { kind: 'step', text: 'Fetching the manifest' } });
    t = performance.now();
    const image = await untainer
      .loadImage(new URL(DEMO_IMAGE!, location.href).href, { cache })
      .catch((error: unknown) => {
        failImage(error);
        throw error;
      });
    emit({
      line: { kind: 'done', text: 'Fetched the manifest', ms: Math.round(performance.now() - t) },
    });
    emit({ line: { kind: 'step', text: 'Booting the VM' } });
    t = performance.now();
    const runtime = await untainer.createRuntime({ worker: true, memoryMiB: 256 });
    rt = runtime;
    emit({ line: { kind: 'done', text: 'Booted the VM', ms: Math.round(performance.now() - t) } });
    emit({ line: { kind: 'step', text: 'Starting node:24-alpine' } });
    t = performance.now();
    // the image's own layer (over a base, the last): the one the chunk grid shows
    const layer = image.layers.at(-1)!;
    // the guest's reads of the layer, by chunk: what the grid lights up
    const seen = new Set<number>();
    const read = layer.read.bind(layer);
    // once the server answered, reads belong to the visitor's commands: they are not part of the
    // trace and do not move the start's time
    let afterStart = false;
    const watched = {
      manifest: image.manifest,
      layers: [
        ...image.layers.slice(0, -1),
        {
          size: layer.size,
          read: async (offset: number, length: number) => {
            const first = Math.floor(offset / chunks.chunkSize);
            const last = Math.floor((offset + Math.max(length, 1) - 1) / chunks.chunkSize);
            const fresh: number[] = [];
            for (let i = first; i <= last; i++) {
              if (seen.has(i)) continue;
              seen.add(i);
              fresh.push(i);
            }
            if (fresh.length) {
              const bytes = cache.stats.bootBytes + cache.stats.sourceBytes;
              if (afterStart) markRead(fresh, 2, bytes);
              else emit({ chunks: fresh, bytes });
            }
            try {
              return await read(offset, length);
            } catch (error) {
              failImage(error);
              throw error;
            }
          },
        },
      ],
    };
    const app = await Promise.race([
      runtime.run(watched, { cmd: ['node', '-e', SERVER], probe: 'http:3000/' }),
      imageFailed,
    ]);
    emit({
      line: { kind: 'done', text: 'Started node:24-alpine', ms: Math.round(performance.now() - t) },
    });
    emit({ line: { kind: 'step', text: 'Waiting for the server' } });
    t = performance.now();
    await Promise.race([app.ready({ timeout: 120_000 }), imageFailed]);
    emit({
      line: { kind: 'done', text: 'Ready', ms: Math.round(performance.now() - t) },
      bytes: cache.stats.bootBytes + cache.stats.sourceBytes,
    });
    const text = await (await app.fetch('/', { port: 3000 })).text();
    emit({ line: { kind: 'output', text: `$ curl localhost:3000\n${text.trim()}` } });
    afterStart = true;
    demo.startCount = demo.readCount;
    demo.startBytes = demo.bytes;
    demo.phase = 'ready';
    openSession(runtime, app, () => cache.stats.bootBytes + cache.stats.sourceBytes);
    return trace;
  } catch (error) {
    void rt?.shutdown({ timeout: 1000 }).catch(() => {});
    clearInterval(timer);
    await playRecording(
      imageError
        ? `The image could not be downloaded (${messageOf(imageError)}). This is a recording of a run in Chrome instead.`
        : `The run stopped (${messageOf(error)}). This is a recording of a run in Chrome instead.`,
    );
    return undefined;
  } finally {
    clearInterval(timer);
    if (demo.mode === 'live') demo.elapsedMs = Math.round(performance.now() - started);
  }
}

/**
 * Play back a recording of a real run, at the speed it happened.
 *
 * @param notice - Why it plays instead of a live run, if it does.
 * @returns A promise that settles once it has played.
 */
export async function playRecording(notice = ''): Promise<void> {
  await endSession();
  reset('recording');
  demo.notice = notice;
  let recording: { events: DemoEvent[] };
  try {
    const res = await fetch('/demo/node-trace.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    recording = (await res.json()) as { events: DemoEvent[] };
  } catch (error) {
    demo.lines = [
      { kind: 'error', text: `The recording could not be loaded (${messageOf(error)}).` },
    ];
    demo.phase = 'failed';
    return;
  }
  const started = performance.now();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const event of recording.events) {
    if (!reduced) {
      const wait = event.t - (performance.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    apply(event);
  }
  demo.startCount = demo.readCount;
  demo.startBytes = demo.bytes;
  demo.phase = 'ready';
}

/** The live VM a visitor types into, between the server's answer and its end. */
interface Session {
  runtime: Runtime;
  app: Container;
  /** The image's bytes downloaded so far. */
  bytes: () => number;
  /** Aborts the command that runs, if one does. */
  abort?: AbortController;
  idle?: ReturnType<typeof setTimeout>;
}

let session: Session | undefined;

/**
 * Keep the VM of a finished start for the visitor's commands, until it has been idle for a
 * while, another run or the recording starts, or the page goes.
 *
 * @param runtime - The runtime.
 * @param app - The container with the server.
 * @param bytes - The image's bytes downloaded so far.
 * @returns Nothing.
 */
function openSession(runtime: Runtime, app: Container, bytes: () => number): void {
  session = { runtime, app, bytes };
  demo.shell = 'idle';
  demo.ended = '';
  armIdle();
}

/**
 * Start the idle clock again: the VM stops when no command came for a while.
 *
 * @returns Nothing.
 */
function armIdle(): void {
  if (!session) return;
  clearTimeout(session.idle);
  session.idle = setTimeout(
    () => void endSession('The VM stopped after 3 minutes without a command.'),
    IDLE_MS,
  );
}

/**
 * Stop the visitor's VM, if there is one, and say why where it shows.
 *
 * @param reason - Why, for the terminal; none when something else takes its place.
 * @returns A promise that settles once the VM is shut down.
 */
export async function endSession(reason = ''): Promise<void> {
  const current = session;
  if (!current) return;
  session = undefined;
  clearTimeout(current.idle);
  current.abort?.abort();
  demo.shell = 'off';
  // a silent end too (the page went, and may come back from the browser's cache) leaves a
  // terminal that says it has stopped
  demo.ended = reason || 'stopped';
  if (reason) pushLine({ kind: 'info', text: reason });
  await current.runtime.shutdown({ timeout: 1000 }).catch(() => {});
}

/**
 * Add a line to the terminal, dropping the oldest past the limit.
 *
 * @param line - The line.
 * @returns Nothing.
 */
function pushLine(line: DemoLine): void {
  demo.lines.push(line);
  if (demo.lines.length > MAX_LINES) demo.lines.splice(0, demo.lines.length - MAX_LINES);
}

/**
 * Stop the command that runs, as Ctrl+C would.
 *
 * @returns Nothing.
 */
export function stopCommand(): void {
  session?.abort?.abort();
}

/**
 * Run a visitor's command in the container and show what it printed, how long it took and what
 * it read of the image. `curl` is the page's own: it asks the container's server through
 * container.fetch (the image has no curl; busybox's `wget` runs in the guest). `clear` empties
 * the terminal.
 *
 * @param input - The command line, as typed.
 * @returns A promise that settles once the command has ended.
 */
export async function runCommand(input: string): Promise<void> {
  const text = input.trim();
  const current = session;
  if (!text || !current || demo.shell !== 'idle') return;
  if (text === 'clear') {
    demo.lines = [];
    armIdle();
    return;
  }
  pushLine({ kind: 'input', text });
  demo.shell = 'busy';
  clearTimeout(current.idle);
  const abort = new AbortController();
  current.abort = abort;
  const count = demo.readCount;
  const bytes = demo.bytes;
  const t = performance.now();
  try {
    const result = /^curl(\s|$)/.test(text)
      ? await curl(current.app, text, abort.signal)
      : await current.app.exec('sh', ['-c', WRAP], {
          input: text,
          timeout: COMMAND_TIMEOUT_MS,
          signal: abort.signal,
        });
    if (session !== current) return;
    // a read is counted when asked for; what it downloaded is known once it arrived
    demo.bytes = current.bytes();
    const out = clean(result.stdout);
    if (out) pushLine({ kind: 'result', text: out });
    const exit = result.exitCode ?? (result.signal === null ? 0 : 128 + result.signal);
    const notes = [];
    // 141: the output was cut, and the command stopped writing on a closed pipe
    if (exit === 141 && result.stdout.length >= OUTPUT_LIMIT)
      notes.push(`output cut at ${OUTPUT_LIMIT / 1024} KB`);
    else if (exit !== 0) notes.push(`exit ${exit}`);
    notes.push(summary(performance.now() - t, demo.readCount - count, demo.bytes - bytes));
    pushLine({ kind: 'info', text: notes.join(' · ') });
  } catch (error) {
    if (session !== current) return;
    const code = (error as { code?: string }).code;
    if (abort.signal.aborted) pushLine({ kind: 'info', text: '^C' });
    else if (code === 'ERR_TIMEOUT')
      pushLine({ kind: 'error', text: `Stopped after ${COMMAND_TIMEOUT_MS / 1000} s.` });
    else if (code === 'ERR_CONTAINER_EXITED' || code === 'ERR_VM' || code === 'ERR_OOM') {
      pushLine({ kind: 'error', text: messageOf(error) });
      await endSession('The VM stopped. Run it again for a new one.');
      return;
    } else pushLine({ kind: 'error', text: messageOf(error) });
  } finally {
    if (session === current) {
      current.abort = undefined;
      demo.shell = 'idle';
      armIdle();
    }
  }
}

/**
 * A small curl: GET (or `-X METHOD`) to the container's server, by `localhost:<port>/path`,
 * `http://localhost:<port>/path` or `/path` (port 3000). `-i` prints the status and headers.
 *
 * @param app - The container.
 * @param line - The command line.
 * @param signal - Aborts the request.
 * @returns What it printed, as a command's result.
 */
async function curl(
  app: Container,
  line: string,
  signal: AbortSignal,
): Promise<{ stdout: string; exitCode: number; signal: null }> {
  const args = line.split(/\s+/).slice(1);
  let method = 'GET';
  let head = false;
  let target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-X' || arg === '--request') method = (args[++i] ?? 'GET').toUpperCase();
    else if (arg === '-i' || arg === '--include') head = true;
    else if (!arg.startsWith('-')) target ??= arg.replace(/^['"]|['"]$/g, '');
  }
  /**
   * An error as curl would print it.
   *
   * @param text - The message.
   * @returns The result.
   */
  const fail = (text: string) => ({ stdout: `curl: ${text}\n`, exitCode: 1, signal: null });
  if (!target) return fail('no URL given; try curl localhost:3000/hello');
  let url: URL;
  try {
    url = new URL(
      /^[a-z]+:\/\//i.test(target)
        ? target
        : `http://${target.startsWith('/') ? 'localhost:3000' : ''}${target}`,
    );
  } catch {
    return fail(`bad URL: ${target}`);
  }
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.protocol !== 'http:')
    return fail(`this curl reaches only the container: try curl localhost:3000${url.pathname}`);
  const port = Number(url.port || 80);
  try {
    const res = await app.fetch(url.pathname + url.search, {
      port,
      method,
      signal: AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]),
    });
    let out = await res.text();
    if (head) {
      const headers = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
      out = `HTTP/1.1 ${res.status} ${res.statusText}\n${headers}\n\n${out}`;
    }
    return { stdout: out.slice(0, OUTPUT_LIMIT), exitCode: 0, signal: null };
  } catch (error) {
    if (signal.aborted) throw error;
    return fail(`(7) Failed to connect to localhost port ${port}: ${messageOf(error)}`);
  }
}

/**
 * A command's output for the terminal: no colour codes, no trailing newline, and the shell's
 * errors as an interactive shell prints them (without the `eval` that runs the command).
 *
 * @param text - The raw output.
 * @returns The text to show.
 */
function clean(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/^sh: eval: line \d+: /gm, 'sh: ')
    .replace(/\s+$/, '');
}

/**
 * What a command cost: its time and what it read of the image.
 *
 * @param ms - Its time.
 * @param fresh - Chunks it read for the first time.
 * @param bytes - Bytes downloaded meanwhile.
 * @returns For example `1.8 s · +84 chunks, 21.0 MB`.
 */
function summary(ms: number, fresh: number, bytes: number): string {
  const time = ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
  if (!fresh) return `${time} · no new chunks`;
  return `${time} · +${fresh} chunk${fresh === 1 ? '' : 's'}, ${(bytes / 1e6).toFixed(1)} MB`;
}
