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

/** Where the demo's image is served from (next to the page; see site/scripts/demo-image.ts). */
export const DEMO_IMAGE = '/images/node-24-alpine/';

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
});

/**
 * Whether this browser can run the VM: WebAssembly with JSPI (unkernel's requirement).
 *
 * @returns True when it can.
 */
export function canRun(): boolean {
  return (
    typeof WebAssembly === 'object' &&
    typeof (WebAssembly as { Suspending?: unknown }).Suspending === 'function'
  );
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
 * Start node:24-alpine in this tab and show what happens, from the runtime's own events.
 *
 * @returns The run's events, for a recording.
 */
export async function runLive(): Promise<DemoEvent[]> {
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
  const timer = setInterval(() => (demo.elapsedMs = Math.round(performance.now() - started)), 50);
  try {
    emit({ line: { kind: 'step', text: 'Loading untainer' } });
    let t = performance.now();
    const untainer = await import('untainer');
    const cache = untainer.createChunkCache();
    emit({
      line: { kind: 'done', text: 'Loaded untainer', ms: Math.round(performance.now() - t) },
    });
    emit({ line: { kind: 'step', text: 'Booting the VM' } });
    t = performance.now();
    const rt = await untainer.createRuntime({ worker: true, memoryMiB: 256 });
    emit({ line: { kind: 'done', text: 'Booted the VM', ms: Math.round(performance.now() - t) } });
    emit({ line: { kind: 'step', text: 'Starting node:24-alpine' } });
    t = performance.now();
    const image = await untainer.loadImage(new URL(DEMO_IMAGE, location.href).href, { cache });
    const layer = image.layers[0]!;
    // the guest's reads of the layer, by chunk: what the grid lights up
    const seen = new Set<number>();
    const read = layer.read.bind(layer);
    const watched = {
      manifest: image.manifest,
      layers: [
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
            return read(offset, length);
          },
        },
      ],
    };
    const app = await rt.run(watched, { cmd: ['node', '-e', SERVER], probe: 'http:3000/' });
    emit({
      line: { kind: 'done', text: 'Started node:24-alpine', ms: Math.round(performance.now() - t) },
    });
    emit({ line: { kind: 'step', text: 'Waiting for the server' } });
    t = performance.now();
    await app.ready({ timeout: 120_000 });
    emit({
      line: { kind: 'done', text: 'Ready', ms: Math.round(performance.now() - t) },
      bytes: cache.stats.bootBytes + cache.stats.sourceBytes,
    });
    const text = await (await app.fetch('/', { port: 3000 })).text();
    emit({ line: { kind: 'output', text: `$ curl localhost:3000\n${text.trim()}` } });
    demo.phase = 'ready';
    void rt.shutdown({ timeout: 1000 });
  } catch (error) {
    emit({ line: { kind: 'error', text: String((error as Error).message ?? error) } });
    demo.phase = 'failed';
  } finally {
    clearInterval(timer);
    demo.elapsedMs = Math.round(performance.now() - started);
  }
  return trace;
}

/**
 * Play back a recording of a real run, at the speed it happened.
 *
 * @returns A promise that settles once it has played.
 */
export async function playRecording(): Promise<void> {
  const recording = (await (await fetch('/demo/node-trace.json')).json()) as {
    events: DemoEvent[];
  };
  reset('recording');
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
