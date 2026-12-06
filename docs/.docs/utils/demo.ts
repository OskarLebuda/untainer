// The landing page's demo: node:24-alpine started in this tab with untainer, or a recording of a
// real run played back. The hero's terminal and the chunk grid both read this state. untainer and
// unkernel are imported only when a run starts, so the page itself does not carry them.
import { reactive } from 'vue';
import chunks from '../data/node-chunks.json';

/** One thing the terminal shows. */
export interface DemoLine {
  text: string;
  kind: 'step' | 'done' | 'output' | 'error';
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

const SERVER = `require('http').createServer((q, s) => s.end('hello from node ' + process.version + ' in this tab\\n')).listen(3000)`;

export const demo = reactive({
  phase: 'idle' as 'idle' | 'running' | 'ready' | 'failed',
  mode: 'live' as 'live' | 'recording',
  lines: [] as DemoLine[],
  /** One state per chunk: 0 never read, 1 read during this run (a plain array: Vue does not track typed arrays). */
  read: Array.from({ length: chunks.chunks }, () => 0),
  readCount: 0,
  bytes: 0,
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
  demo.notice = '';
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
  if (event.chunks) {
    for (const i of event.chunks) {
      if (!demo.read[i]) {
        demo.read[i] = 1;
        demo.readCount++;
      }
    }
  }
  if (event.bytes !== undefined) demo.bytes = event.bytes;
}

/**
 * Start node:24-alpine in this tab and show what happens, from the runtime's own events. When
 * the image cannot be downloaded (its manifest, a boot part and then its chunk, anything) or the
 * run fails otherwise, the recording plays instead, with a line that says why.
 *
 * @returns The run's events, for a recording, or undefined when the recording played instead.
 */
export async function runLive(): Promise<DemoEvent[] | undefined> {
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
            if (fresh.length)
              emit({ chunks: fresh, bytes: cache.stats.bootBytes + cache.stats.sourceBytes });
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
    demo.phase = 'ready';
    void runtime.shutdown({ timeout: 1000 });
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
  demo.phase = 'ready';
}
