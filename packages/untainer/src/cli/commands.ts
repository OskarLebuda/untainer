import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build, defaultCacheDir } from '../build/build.ts';
import { UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import {
  createChunkCache,
  createRuntime,
  dirStore,
  hostVolume,
  loadImage,
  publishPort,
  resolveReference,
  tmpfsVolume,
} from '../node.ts';
import type { Volume } from '../types/volume.ts';
import type { BuildProfile, BuildProgress, SlimMode } from '../types/build.ts';
import type { Image } from '../types/image.ts';
import type { LayerIndex } from '../types/pack.ts';
import type { Help } from '../types/cli.ts';
import { paint, renderHelp } from './style.ts';
import { StatusLine } from './status.ts';
import {
  BASE_HELP,
  BENCH_HELP,
  BUILD_HELP,
  IMAGES_HELP,
  INSPECT_HELP,
  PRUNE_HELP,
  RUN_HELP,
  SERVE_HELP,
} from './usage.ts';
import { cachedImages, cacheParts, prune, prunePlan } from './cache.ts';
import { serveDirectory } from './serve.ts';

/** Each build step while it runs, and once it is done. */
const STEPS: Record<BuildProgress['step'], [running: string, done: string]> = {
  resolve: ['Resolving image', 'Resolved image'],
  download: ['Fetching layers', 'Fetched layers'],
  build: ['Building erofs image', 'Built erofs image'],
  pack: ['Packing chunks', 'Packed chunks'],
  layout: ['Laying the image out by its start', 'Laid the image out by its start'],
  slim: ['Slimming and starting it again', 'Slimmed and started it again'],
  profile: ['Profiling the start', 'Profiled the start'],
};

/**
 * `untainer build`: an OCI image to a micro-image directory.
 *
 * @param argv - The arguments after `build`.
 * @returns A promise that settles once the image is written.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, and what the build throws.
 */
export async function buildMain(argv: string[]): Promise<void> {
  const dash = argv.indexOf('--');
  const profileCmd = dash >= 0 ? argv.slice(dash + 1) : [];
  // --slim alone is --slim=files: parseArgs has no options with an optional value
  const own = (dash >= 0 ? argv.slice(0, dash) : argv).map((a) =>
    a === '--slim' ? '--slim=files' : a,
  );
  const { values, positionals } = parse(own, BUILD_HELP, {
    out: { type: 'string', short: 'o' },
    'chunk-size': { type: 'string' },
    'zstd-level': { type: 'string' },
    probe: { type: 'string' },
    memory: { type: 'string' },
    env: { type: 'string', short: 'e', multiple: true },
    'no-profile': { type: 'boolean' },
    profile: { type: 'string' },
    'profile-script': { type: 'string' },
    'no-layout': { type: 'boolean' },
    'boot-part-size': { type: 'string' },
    base: { type: 'string', multiple: true },
    'no-base': { type: 'boolean' },
    slim: { type: 'string' },
    keep: { type: 'string', multiple: true },
    'no-trace': { type: 'boolean' },
    mirror: { type: 'string', multiple: true },
    json: { type: 'boolean' },
  });
  const ref = single(positionals, 'REF', BUILD_HELP);
  const started = performance.now();
  if (!values.json)
    note(
      `${paint(['bold', 'blueBright'], 'Building', process.stderr)} ${paint('bold', ref, process.stderr)}\n`,
    );
  const result = await build(ref, {
    outDir: values.out ?? defaultOutDir(ref),
    chunkSize: values['chunk-size'] ? parseSize(values['chunk-size']) : undefined,
    zstdLevel: values['zstd-level'] ? parseLevel(values['zstd-level']) : undefined,
    probe: values.probe,
    memoryMiB: values.memory ? parseMemory(values.memory) : undefined,
    profile: !values['no-profile'],
    ...(values.profile ? { fromProfile: await readProfile(values.profile) } : {}),
    layout: !values['no-layout'],
    profileEnv: parseEnv(values.env ?? []),
    ...(profileCmd.length ? { profileCmd } : {}),
    ...(values['profile-script'] ? { profileScript: values['profile-script'] } : {}),
    ...(values['boot-part-size'] !== undefined
      ? { bootPartSize: values['boot-part-size'] === '0' ? 0 : parseSize(values['boot-part-size']) }
      : {}),
    ...(values['no-base'] ? { bases: [] } : values.base ? { bases: values.base } : {}),
    ...(values.slim
      ? {
          slim: {
            mode: parseSlimMode(values.slim),
            keep: values.keep ?? [],
            trace: !values['no-trace'],
          },
        }
      : {}),
    mirrors: values.mirror,
    onProgress: values.json ? undefined : buildReporter(),
    onWarning: (message) => warn(message),
  });
  if (values.json) {
    const { dir, timings, sizes, manifest } = result;
    process.stdout.write(`${JSON.stringify({ dir, timings, sizes, manifest }, null, 2)}\n`);
    return;
  }
  const { ociCompressed, image, chunksCompressed } = result.sizes;
  const total = seconds(Math.round(performance.now() - started));
  note(
    `\n${paint(['bold', 'green'], 'Built', process.stderr)} ${paint('bold', ref, process.stderr)} in ${total}`,
  );
  const rows: Array<[string, string]> = [
    ...(result.base
      ? [
          [
            'base',
            `${result.base.name} ${paint('gray', relativeDir(result.base.dir), process.stderr)}`,
          ] as [string, string],
        ]
      : []),
    ['OCI layers', mb(ociCompressed)],
    ['erofs image', mb(image)],
    [
      'chunks',
      `${mb(chunksCompressed)} ${paint('gray', `(${result.base ? 'the layer over the base' : '1 layer'}, zstd)`, process.stderr)}`,
    ],
    ...(result.slim
      ? [
          [
            'slim',
            `${mb(result.slim.keptBytes)} left ${paint('gray', `(${result.slim.removed} of ${result.slim.chunks} chunks removed)`, process.stderr)}`,
          ] as [string, string],
        ]
      : []),
    ...(result.manifest.profile?.memoryMiB
      ? [['memory', `${result.manifest.profile.memoryMiB} MiB`] as [string, string]]
      : []),
    ...result.manifest.layers.flatMap((l) =>
      l.boot
        ? [
            [
              'boot bundle',
              `${mb(l.boot.parts.reduce((n, p) => n + p.size, 0))} ${paint('gray', `(${l.boot.parts.length} parts of at most ${mb(l.boot.partSize)})`, process.stderr)}`,
            ] as [string, string],
          ]
        : [],
    ),
    ['output', paint('cyan', relativeDir(result.dir), process.stderr)],
  ];
  for (const [label, value] of rows)
    note(`  ${paint('bold', label.padEnd(13), process.stderr)}${value}`);
}

/**
 * Parse `-v HOST:CONTAINER[:ro]` and `--tmpfs CONTAINER[:SIZE]` into volumes.
 *
 * @param volume - The `-v` values.
 * @param tmpfs - The `--tmpfs` values.
 * @returns Container paths to volumes.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a value without a container path, or a container
 *   path that is not absolute.
 */
function parseVolumes(volume: string[], tmpfs: string[]): Record<string, Volume> {
  const volumes: Record<string, Volume> = {};
  for (const v of volume) {
    const parts = v.split(':');
    const readOnly = parts.length === 3 && parts[2] === 'ro';
    if (
      parts.length < 2 ||
      parts.length > 3 ||
      (parts.length === 3 && !readOnly) ||
      !parts[1]?.startsWith('/')
    ) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `-v ${v}: expected HOST:CONTAINER[:ro], CONTAINER absolute`,
      );
    }
    volumes[parts[1]] = hostVolume(parts[0]!, { readOnly });
  }
  for (const t of tmpfs) {
    const [path = '', size] = t.split(':');
    if (!path.startsWith('/')) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `--tmpfs ${t}: expected CONTAINER[:SIZE], absolute`,
      );
    }
    volumes[path] = tmpfsVolume(size ? { sizeMiB: parseMemory(size) } : {});
  }
  return volumes;
}

/**
 * Parse `--slim`'s value.
 *
 * @param value - `files` or `chunks`.
 * @returns The mode.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything else.
 */
function parseSlimMode(value: string): SlimMode {
  if (value === 'files' || value === 'chunks') return value;
  throw new UntainerError('ERR_UNSUPPORTED', `--slim=${value}: expected files or chunks`);
}

/**
 * Read a build profile (`profile.json` of an earlier build) for `--profile`.
 *
 * @param path - The file.
 * @returns The profile.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when it cannot be read or is not a profile.
 */
async function readProfile(path: string): Promise<BuildProfile> {
  let profile: BuildProfile;
  try {
    profile = JSON.parse(await readFile(path, 'utf8')) as BuildProfile;
  } catch (error) {
    throw new UntainerError('ERR_UNSUPPORTED', `--profile ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (
    profile?.schema !== 1 ||
    typeof profile.built !== 'string' ||
    !Array.isArray(profile.blocks) ||
    !Array.isArray(profile.readOrder) ||
    typeof profile.memoryMiB !== 'number'
  ) {
    throw new UntainerError('ERR_UNSUPPORTED', `--profile ${path}: not a build profile (schema 1)`);
  }
  return profile;
}

/**
 * `untainer base`: an OCI image as a base for other images, in the bases directory.
 *
 * @param argv - The arguments after `base`.
 * @returns A promise that settles once the base is written.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, and what the build throws.
 */
export async function baseMain(argv: string[]): Promise<void> {
  const { values, positionals } = parse(argv, BASE_HELP, {
    out: { type: 'string', short: 'o' },
    mirror: { type: 'string', multiple: true },
  });
  const ref = single(positionals, 'REF', BASE_HELP);
  const started = performance.now();
  note(
    `${paint(['bold', 'blueBright'], 'Building base', process.stderr)} ${paint('bold', ref, process.stderr)}\n`,
  );
  const result = await build(ref, {
    outDir: values.out ?? join(defaultCacheDir(), 'bases', basename(defaultOutDir(ref))),
    asBase: true,
    bases: [],
    // a start of its shell: what every image over it reads first, for its layout and boot bundle
    probe: 'exec:/bin/true',
    profileCmd: ['/bin/sleep', '3600'],
    mirrors: values.mirror,
    onProgress: buildReporter(),
  });
  note(
    `\n${paint(['bold', 'green'], 'Built base', process.stderr)} ${paint('bold', ref, process.stderr)} in ${seconds(Math.round(performance.now() - started))}`,
  );
  note(
    `  ${paint('bold', 'output'.padEnd(13), process.stderr)}${paint('cyan', relativeDir(result.dir), process.stderr)}`,
  );
}

/**
 * `untainer run`: start a container and stream its output until it exits.
 *
 * @param argv - The arguments after `run`; a command for the container follows `--`.
 * @returns A promise that settles once the container and the VM are gone; the process exit
 *   code is the container's.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, and what loading, building or
 *   running throws.
 */
export async function runMain(argv: string[]): Promise<void> {
  const dash = argv.indexOf('--');
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const cmd = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parse(own, RUN_HELP, {
    env: { type: 'string', short: 'e', multiple: true },
    name: { type: 'string' },
    user: { type: 'string', short: 'u' },
    workdir: { type: 'string', short: 'w' },
    'no-init': { type: 'boolean' },
    memory: { type: 'string' },
    publish: { type: 'string', short: 'p', multiple: true },
    volume: { type: 'string', short: 'v', multiple: true },
    tmpfs: { type: 'string', multiple: true },
  });
  const ref = single(positionals, 'IMAGE', RUN_HELP);
  const volumes = parseVolumes(values.volume ?? [], values.tmpfs ?? []);
  const publish = (values.publish ?? []).map(parsePublish);
  // a taken port fails at once, before the image is loaded and the VM boots
  await Promise.all(publish.map((p) => assertPortFree(p.host, p.container)));
  const env = parseEnv(values.env ?? []);
  // what happens before the container's own output, on stderr: stdout is the container's
  const status = new StatusLine();
  /**
   * Run one step under the status line, and replace it with a ✓ line and the step's time.
   *
   * @param label - The step while it runs.
   * @param done - The step once done.
   * @param work - The step's work.
   * @returns What the work returned.
   * @throws {unknown} Whatever the work throws; the status line is cleared first.
   */
  const step = async <T>(label: string, done: string, work: () => Promise<T>): Promise<T> => {
    status.start(label);
    try {
      const value = await work();
      status.done(
        `  ${paint('green', '✓', process.stderr)} ${done.padEnd(20)}${paint('gray', seconds(Math.round(status.elapsed())).padStart(8), process.stderr)}`,
      );
      return value;
    } catch (error) {
      status.done(`  ${paint('red', '✗', process.stderr)} ${label}`);
      throw error;
    }
  };
  note(
    `${paint(['bold', 'blueBright'], 'Running', process.stderr)} ${paint('bold', ref, process.stderr)}\n`,
  );
  const image = await step('Loading image', 'Loaded image', () =>
    resolveImage(ref, (message) =>
      status.log(`${paint(['bold', 'yellow'], 'warning:', process.stderr)} ${message}`),
    ),
  );
  const rt = await step('Booting VM', 'Booted VM', () =>
    createRuntime({
      images: [image],
      memoryMiB: values.memory ? parseMemory(values.memory) : undefined,
    }),
  );
  try {
    const container = await step('Starting container', 'Started container', () =>
      rt.run(image, {
        name: values.name,
        user: values.user,
        workdir: values.workdir,
        init: !values['no-init'],
        env,
        ...(cmd.length > 0 ? { cmd } : {}),
        ...(Object.keys(volumes).length ? { volumes } : {}),
      }),
    );
    const published = await Promise.all(
      publish.map((p) => publishPort(container, { hostPort: p.host, containerPort: p.container })),
    );
    const unpublished = image.manifest.config.ports.filter(
      (port) => !published.some((p) => p.containerPort === port),
    );
    const portNote = published.length
      ? ` ${paint('gray', `· ${published.map((p) => `${p.url} → ${p.containerPort}`).join(', ')}`, process.stderr)}`
      : unpublished.length
        ? ` ${paint('gray', `· port ${unpublished.join(', ')} listens inside the VM; publish it with -p ${unpublished[0]}:${unpublished[0]}`, process.stderr)}`
        : '';
    note(
      `\n${paint(['bold', 'green'], container.name, process.stderr)} is running${portNote}\n${paint('gray', 'its output follows; Ctrl-C stops it', process.stderr)}\n`,
    );
    // the probe's result as a line of its own; the container's output streams meanwhile
    const started = performance.now();
    void container.ready({ timeout: 120_000 }).then(
      () =>
        note(
          `  ${paint('green', '✓', process.stderr)} ${'Ready'.padEnd(20)}${paint('gray', seconds(Math.round(performance.now() - started)).padStart(8), process.stderr)}` +
            (published.length
              ? `  ${published.map((p) => paint('cyan', p.url, process.stderr)).join(' ')}`
              : ''),
        ),
      () => {},
    );
    /**
     * Stop the container when the user presses Ctrl-C or the process is asked to end.
     *
     * @returns Nothing; the stop finishes in the background.
     */
    const interrupt = () => {
      note(paint('gray', `\nstopping ${container.name}...`, process.stderr));
      void container.stop();
    };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    await Promise.all([
      pipeLines(container.logs({ stream: 'stdout' }), process.stdout),
      pipeLines(container.logs({ stream: 'stderr' }), process.stderr),
    ]);
    const status = await container.wait();
    if (status.oomKilled) {
      note(
        `${paint(['bold', 'red'], 'error:', process.stderr)} out of memory: ${status.oomMessage ?? 'the guest kernel killed the container'}. ` +
          `The VM has ${rt.vm.memoryMiB} MiB; give it more with --memory.`,
      );
    }
    if (status.fetchFailed) {
      for (const f of status.fetchFailed) {
        note(
          `${paint(['bold', 'red'], 'error:', process.stderr)} the container could not read ${f.files.length ? f.files.join(', ') : 'part of its image'}: ${f.message}`,
        );
      }
    }
    if (status.slimMissing) {
      const files = status.slimMissing;
      note(
        `${paint(['bold', 'red'], 'error:', process.stderr)} the container read what --slim removed from the image: ${files.length ? files.join(', ') : 'files the image does not name'}. ` +
          `Build it with ${files.length ? files.map((f) => `--keep ${f}`).join(' ') : '--keep <path>'}, or with --slim instead of --slim=chunks.`,
      );
    }
    process.exitCode = status.exitCode ?? 128 + (status.signal ?? 0);
  } finally {
    await rt.shutdown({ timeout: 2000 });
  }
}

/**
 * `untainer images`: the images in the cache directory and what else it holds.
 *
 * @param argv - The arguments after `images`.
 * @returns A promise that settles once the list is printed.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments.
 */
export async function imagesMain(argv: string[]): Promise<void> {
  const { values } = parse(argv, IMAGES_HELP, { json: { type: 'boolean' } });
  const cacheDir = defaultCacheDir();
  const images = await cachedImages(cacheDir);
  const parts = await cacheParts(cacheDir);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ cacheDir, images, parts }, null, 2)}\n`);
    return;
  }
  const rows: [string, string, string, string][] = images.map((image) => [
    image.name ?? paint('red', '(not a valid image)'),
    mb(image.bytes),
    image.created.toISOString().slice(0, 16).replace('T', ' '),
    paint('gray', image.source ?? relativeDir(image.dir)),
  ]);
  const header: [string, string, string, string] = ['IMAGE', 'SIZE', 'CREATED', 'SOURCE'];
  printTable([header.map((h) => paint('bold', h)) as typeof header, ...rows]);
  if (images.length === 0) process.stdout.write(`${paint('gray', 'no images in the cache')}\n`);
  process.stdout.write(`\n${paint('bold', 'Cache')} ${paint('gray', relativeDir(cacheDir))}\n`);
  printTable(
    parts.map((p) => [p.name, mb(p.bytes), `${p.files} files`, paint('gray', p.description)]),
  );
}

/**
 * `untainer prune`: remove unused things from the cache directory.
 *
 * @param argv - The arguments after `prune`.
 * @returns A promise that settles once they are removed (or listed, with `--dry-run`).
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments.
 */
export async function pruneMain(argv: string[]): Promise<void> {
  const { values } = parse(argv, PRUNE_HELP, {
    'dry-run': { type: 'boolean' },
    all: { type: 'boolean' },
  });
  const items = await prunePlan(defaultCacheDir(), { all: values.all });
  const total = items.reduce((n, i) => n + i.bytes, 0);
  // single chunks are many: list them as one line
  const chunks = items.filter((i) => i.reason.startsWith('a chunk'));
  const others = items.filter((i) => !i.reason.startsWith('a chunk'));
  for (const item of others) {
    process.stdout.write(
      `${mb(item.bytes).padStart(9)}  ${relativeDir(item.path)}  ${paint('gray', item.reason)}\n`,
    );
  }
  if (chunks.length > 0) {
    const bytes = chunks.reduce((n, i) => n + i.bytes, 0);
    process.stdout.write(
      `${mb(bytes).padStart(9)}  ${chunks.length} chunks  ${paint('gray', chunks[0]!.reason)}\n`,
    );
  }
  if (items.length === 0) {
    process.stdout.write(`${paint('gray', 'nothing to remove')}\n`);
    return;
  }
  if (values['dry-run']) {
    process.stdout.write(
      `${paint('bold', 'Would free')} ${mb(total)} ${paint('gray', '(dry run: nothing removed)')}\n`,
    );
    return;
  }
  const freed = await prune(items);
  process.stdout.write(`${paint(['bold', 'green'], 'Freed')} ${mb(freed)}\n`);
}

/** ANSI colour codes, which take no room on the terminal. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Print rows as left-aligned columns.
 *
 * @param rows - The cells; ANSI colours do not count towards the width.
 * @returns Nothing.
 */
function printTable(rows: string[][]): void {
  /**
   * The width of a cell as the terminal shows it.
   *
   * @param s - The cell.
   * @returns Its length without ANSI colour codes.
   */
  const width = (s: string) => s.replace(ANSI, '').length;
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => width(r[c] ?? '')))) ?? [];
  for (const row of rows) {
    const cells = row.map((cell, c) =>
      c === row.length - 1 ? cell : cell + ' '.repeat(widths[c]! - width(cell) + 2),
    );
    process.stdout.write(`${cells.join('')}\n`);
  }
}

/**
 * `untainer serve`: a directory over HTTP, with the headers untainer needs.
 *
 * @param argv - The arguments after `serve`.
 * @returns A promise that settles once the server listens; it runs until the process ends.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments or a port that cannot be bound.
 */
export async function serveMain(argv: string[]): Promise<void> {
  const { values, positionals } = parse(argv, SERVE_HELP, {
    port: { type: 'string', short: 'p' },
    host: { type: 'string' },
    isolate: { type: 'boolean' },
  });
  if (positionals.length > 1) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `expected at most one DIR\n\nUsage: ${SERVE_HELP.usage}`,
    );
  }
  const dir = resolve(positionals[0] ?? '.');
  const port = values.port === undefined ? 8080 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UntainerError('ERR_UNSUPPORTED', `--port must be a port number, not ${values.port}`);
  }
  const host = values.host ?? '127.0.0.1';
  const isolate = values.isolate ?? false;
  const server = await serveDirectory(dir, { port, host, isolate }).catch((error: Error) => {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `cannot listen on ${host}:${port}: ${error.message}`,
    );
  });
  const address = server.address() as { port: number };
  note(
    `${paint(['bold', 'blueBright'], 'Serving', process.stderr)} ${paint('bold', relativeDir(dir), process.stderr)} ${paint('gray', 'at', process.stderr)} ${paint('bold', `http://${host}:${address.port}/`, process.stderr)}`,
  );
  note(
    paint(
      'gray',
      `  ${isolate ? 'cross-origin isolated (COOP, COEP), ' : ''}CORS for other origins; Ctrl-C stops`,
      process.stderr,
    ),
  );
}

/**
 * `untainer bench`: a cold and warm starts of an image, measured.
 *
 * @param argv - The arguments after `bench`; a command for the container follows `--`.
 * @returns A promise that settles once the result is printed.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, and what loading or running throws.
 */
export async function benchMain(argv: string[]): Promise<void> {
  const dash = argv.indexOf('--');
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const cmd = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parse(own, BENCH_HELP, {
    env: { type: 'string', short: 'e', multiple: true },
    probe: { type: 'string' },
    memory: { type: 'string' },
    runs: { type: 'string' },
    json: { type: 'boolean' },
  });
  const ref = single(positionals, 'IMAGE', BENCH_HELP);
  const env = parseEnv(values.env ?? []);
  const warmRuns = values.runs === undefined ? 1 : Number(values.runs);
  if (!Number.isInteger(warmRuns) || warmRuns < 0) {
    throw new UntainerError('ERR_UNSUPPORTED', `--runs must be a whole number, not ${values.runs}`);
  }
  const storeDir = mkdtempSync(join(tmpdir(), 'untainer-bench-'));
  const store = dirStore(storeDir);
  const runs = [];
  try {
    for (let i = 0; i <= warmRuns; i++) {
      const cache = createChunkCache();
      const image = await loadImage(ref, { store, cache });
      const rt = await createRuntime({
        images: [image],
        memoryMiB: values.memory ? parseMemory(values.memory) : undefined,
      });
      try {
        const started = performance.now();
        const container = await rt.run(image, {
          env,
          ...(cmd.length > 0 ? { cmd } : {}),
          ...(values.probe ? { probe: values.probe } : {}),
        });
        await container.ready({ timeout: 300_000 });
        const s = cache.stats;
        runs.push({
          start: i === 0 ? 'cold' : 'warm',
          readyMs: Math.round(performance.now() - started),
          memoryMiB: rt.vm.memoryMiB,
          source: { chunks: s.sourceChunks, bytes: s.sourceBytes },
          boot: { chunks: s.bootChunks, bytes: s.bootBytes },
          store: { chunks: s.storeChunks + s.pendingChunks, bytes: s.storeBytes },
          cache: { hits: s.hits, decoded: s.decoded, decodeMs: Math.round(s.decodeMs) },
        });
        await container.stop({ timeout: 2000 });
      } finally {
        await rt.shutdown({ timeout: 2000 });
      }
      // the store's writes finish in the background: let them end before the next start
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ image: ref, runs }, null, 2)}\n`);
    return;
  }
  for (const r of runs) {
    process.stdout.write(
      `${paint('bold', r.start.padEnd(5))} ready ${paint('bold', seconds(r.readyMs))}  boot bundle ${r.boot.chunks} chunks (${mb(r.boot.bytes)})  single chunks ${r.source.chunks} (${mb(r.source.bytes)})  store ${r.store.chunks}  decoded ${r.cache.decoded} in ${seconds(r.cache.decodeMs)}\n`,
    );
  }
}

/**
 * Read `KEY=VALUE` pairs from the command line.
 *
 * @param pairs - The values of `--env`.
 * @returns The environment.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a pair without `=` or key.
 */
function parseEnv(pairs: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kv of pairs) {
    const at = kv.indexOf('=');
    if (at <= 0) throw new UntainerError('ERR_UNSUPPORTED', `--env needs KEY=VALUE, got ${kv}`);
    env[kv.slice(0, at)] = kv.slice(at + 1);
  }
  return env;
}

/**
 * `untainer inspect`: what an image directory holds.
 *
 * @param argv - The arguments after `inspect`.
 * @returns A promise that settles once the report is printed.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, `ERR_IMAGE_NOT_FOUND` without a
 *   manifest, `ERR_SCHEMA` or `ERR_MANIFEST` for an invalid one.
 */
export async function inspectMain(argv: string[]): Promise<void> {
  const { values, positionals } = parse(argv, INSPECT_HELP, { json: { type: 'boolean' } });
  const dir = resolve(single(positionals, 'DIR', INSPECT_HELP));
  const text = await readFile(join(dir, 'manifest.json'), 'utf8').catch((error: Error) => {
    throw new UntainerError('ERR_IMAGE_NOT_FOUND', `no image at ${dir} (it has no manifest.json)`, {
      cause: error,
    });
  });
  const manifest = parseManifest(JSON.parse(text));
  const layers = await Promise.all(
    manifest.layers.map(async (layer) => {
      const indexPath = join(dir, 'layers', `${layer.digest.slice('sha256:'.length)}.json`);
      const index = JSON.parse(await readFile(indexPath, 'utf8')) as LayerIndex;
      // chunks --slim removed have no file
      const removed = new Set(layer.removed ?? []);
      const stored = index.chunks.filter((h, i): h is string => h !== null && !removed.has(i));
      let compressed = 0;
      for (const hash of stored) {
        compressed += (await stat(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))).size;
      }
      return {
        ...layer,
        chunkSize: index.chunkSize,
        chunks: index.chunks.length,
        storedChunks: stored.length,
        removedChunks: removed.size,
        compressedBytes: compressed,
      };
    }),
  );
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ dir, manifest, layers }, null, 2)}\n`);
    return;
  }
  const c = manifest.config;
  const out: string[] = [
    paint(['bold', 'blueBright'], `${manifest.name}${manifest.tag ? `:${manifest.tag}` : ''}`) +
      paint('gray', `  schema ${manifest.schema} · ${manifest.arch}`),
  ];
  /**
   * Add a section with a coloured heading and two aligned columns.
   *
   * @param title - Section heading.
   * @param rows - Label and value of each row.
   * @returns Nothing.
   */
  const section = (title: string, rows: Array<[string, string]>) => {
    const width = Math.max(...rows.map(([label]) => label.length));
    out.push('', paint(['bold', 'blue'], `${title}:`));
    for (const [label, value] of rows)
      out.push(`  ${paint('bold', label.padEnd(width + 2))}${value}`);
  };
  if (manifest.source) {
    section('Source', [
      ['ref', manifest.source.ref],
      ...(manifest.source.digest
        ? [['digest', paint('gray', manifest.source.digest)] as [string, string]]
        : []),
    ]);
  }
  for (const l of layers) {
    section(`Layer (${l.role})`, [
      ['digest', paint('gray', l.digest)],
      ['erofs', mb(l.size)],
      [
        'chunks',
        `${l.storedChunks} of ${l.chunks} stored, ${l.chunkSize / 1024} KiB each${l.removedChunks ? `, ${l.removedChunks} removed by --slim` : ''}`,
      ],
      ['compressed', mb(l.compressedBytes)],
    ]);
  }
  section('Config', [
    ['command', paint('cyan', [...c.entrypoint, ...c.cmd].join(' '))],
    ['user', c.user],
    ['workdir', c.workdir],
    ...(c.ports.length > 0 ? [['ports', c.ports.join(', ')] as [string, string]] : []),
    ...(manifest.profile?.probe ? [['probe', manifest.profile.probe] as [string, string]] : []),
  ]);
  process.stdout.write(`${out.join('\n')}\n`);
}

/**
 * Parse a command's arguments, answering `--help` with its usage.
 *
 * @param argv - The arguments after the command.
 * @param help - The command's help.
 * @param options - Its options, for `parseArgs`.
 * @returns The parsed values and positionals.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for an unknown option or a missing value.
 */
function parse<T extends NonNullable<Parameters<typeof parseArgs>[0]>['options']>(
  argv: string[],
  help: Help,
  options: T,
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${renderHelp(help)}\n`);
    process.exit(0);
  }
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UntainerError('ERR_UNSUPPORTED', `${(error as Error).message} (see --help)`);
  }
}

/**
 * The one positional argument a command takes.
 *
 * @param positionals - What `parseArgs` found.
 * @param name - The argument's name in the usage, for the message.
 * @param help - The command's help, for the message.
 * @returns The argument.
 * @throws {UntainerError} `ERR_UNSUPPORTED` when there is none or more than one.
 */
function single(positionals: string[], name: string, help: Help): string {
  if (positionals.length !== 1) {
    throw new UntainerError('ERR_UNSUPPORTED', `expected one ${name}\n\nUsage: ${help.usage}`);
  }
  return positionals[0]!;
}

/**
 * Read a memory size in MiB from the command line.
 *
 * @param text - The flag's value.
 * @returns The size.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything but a positive integer.
 */
function parseMemory(text: string): number {
  const mib = Number(text);
  if (!Number.isInteger(mib) || mib <= 0) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `--memory must be a positive number of MiB, not ${text}`,
    );
  }
  return mib;
}

/**
 * Fail early when a host port to publish on is taken. The port is bound and released at once;
 * `publishPort()` binds it again once the container runs.
 *
 * @param hostPort - The host's port (0 always passes).
 * @param containerPort - The container's port, for the message.
 * @returns A promise that settles when the port is free.
 * @throws {UntainerError} `ERR_PORT_IN_USE` when it is taken.
 */
async function assertPortFree(hostPort: number, containerPort: number): Promise<void> {
  if (hostPort === 0) return;
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE'
          ? new UntainerError(
              'ERR_PORT_IN_USE',
              `port ${hostPort} on 127.0.0.1 is in use; publish on another one (-p <free port>:${containerPort})`,
            )
          : error,
      ),
    );
    server.listen(hostPort, '127.0.0.1', () => server.close(() => resolve()));
  });
}

/**
 * Read `-p HOST:CONTAINER` (or `-p PORT` for the same port on both sides).
 *
 * @param text - The flag's value.
 * @returns The host and container ports.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything else.
 */
function parsePublish(text: string): { host: number; container: number } {
  const m = /^(\d+)(?::(\d+))?$/.exec(text);
  const host = Number(m?.[1]);
  const container = Number(m?.[2] ?? m?.[1]);
  if (!m || host > 65535 || container < 1 || container > 65535) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `-p needs HOST:CONTAINER ports, such as 8080:80, not ${text}`,
    );
  }
  return { host, container };
}

/**
 * Read a zstd level from the command line.
 *
 * @param text - The flag's value.
 * @returns The level.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything but an integer from 1 to 22.
 */
function parseLevel(text: string): number {
  const level = Number(text);
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `--zstd-level must be an integer from 1 to 22, not ${text}`,
    );
  }
  return level;
}

/**
 * Load an image directory or a micro-image reference (`gh:...`, a URL), or build an OCI
 * reference into the cache first and load that.
 *
 * @param arg - A directory with `manifest.json`, a micro-image reference, or an OCI reference.
 * @param onWarning - Prints what a resolver warns about (default: a `warning:` line on stderr).
 * @returns The image.
 * @throws {UntainerError} From loading or building.
 */
async function resolveImage(
  arg: string,
  onWarning: (message: string) => void = warn,
): Promise<Image> {
  if (existsSync(join(arg, 'manifest.json'))) return loadImage(arg);
  if (await resolveReference(arg)) return loadImage(arg, { onWarning });
  const dir = join(defaultCacheDir(), 'images', arg.replace(/[^a-zA-Z0-9._-]/g, '_'));
  if (!existsSync(join(dir, 'manifest.json'))) {
    note(
      `${paint(['bold', 'blueBright'], 'Building', process.stderr)} ${paint('bold', arg, process.stderr)} ${paint('gray', 'into the cache', process.stderr)}`,
    );
    await build(arg, { outDir: dir });
  }
  return loadImage(dir);
}

/**
 * Write lines from an async iterator to a stream.
 *
 * @param lines - The lines, without line endings.
 * @param out - stdout or stderr.
 * @returns A promise that settles once the iterator ends.
 */
async function pipeLines(lines: AsyncIterable<string>, out: NodeJS.WritableStream): Promise<void> {
  for await (const line of lines) out.write(`${line}\n`);
}

/**
 * Show build steps as they run: a live status line with a spinner (and, while layers download,
 * megabytes and speed), replaced by a ✓ line with the step's time when it ends.
 *
 * @returns A progress callback for `build()`.
 */
function buildReporter(): (event: BuildProgress) => void {
  const status = new StatusLine();
  return (event) => {
    const [running, finished] = STEPS[event.step];
    if (event.state === 'start') status.start(running);
    else if (event.state === 'progress' && event.bytes) {
      const { done, total } = event.bytes;
      // cached layers count as done at once, so a speed is shown only after the first second
      const seconds = status.elapsed() / 1000;
      const speed = seconds >= 1 ? ` · ${mb(done / seconds)}/s` : '';
      status.update(`${mb(done)} / ${mb(total)}${speed}`);
    } else if (event.state === 'done') {
      const check = paint('green', '✓', process.stderr);
      const time = paint('gray', seconds(event.ms ?? 0).padStart(8), process.stderr);
      status.done(`  ${check} ${finished.padEnd(20)}${time}`);
    }
  };
}

/**
 * Print a warning, on stderr.
 *
 * @param message - What to warn about.
 * @returns Nothing.
 */
function warn(message: string): void {
  note(`${paint(['bold', 'yellow'], 'warning:', process.stderr)} ${message}`);
}

/**
 * Print one of untainer's own lines, on stderr (stdout belongs to the container or to --json).
 *
 * @param line - The line, styled already.
 * @returns Nothing.
 */
function note(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * A directory as people would type it: relative to the current one when it is inside it.
 *
 * @param dir - An absolute directory.
 * @returns `./name`, or `dir` unchanged.
 */
function relativeDir(dir: string): string {
  const rel = relative(process.cwd(), dir);
  return rel && !rel.startsWith('..') ? `./${rel}` : dir;
}

/**
 * The default output directory for a reference: `dist/<name>-<tag>` below the current directory,
 * so that a build does not litter the root of the project it runs in.
 *
 * @param ref - An image reference.
 * @returns For example `<cwd>/dist/postgres-17-alpine`.
 */
function defaultOutDir(ref: string): string {
  const last = ref.replace(/@.*$/, '').split('/').pop() ?? 'image';
  return resolve('dist', last.replace(':', '-'));
}

/**
 * Parse a size such as `256k`, `1m` or `65536`.
 *
 * @param text - The size.
 * @returns Bytes.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for anything that is not a positive size.
 */
function parseSize(text: string): number {
  const m = /^(\d+)([km]?)$/i.exec(text.trim());
  if (!m) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `invalid size ${text}: use bytes, or a number with k or m`,
    );
  }
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1);
}

/**
 * Format milliseconds for people.
 *
 * @param ms - Milliseconds.
 * @returns For example `1.5 s` or `320 ms`.
 */
function seconds(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

/**
 * Format bytes as megabytes for people.
 *
 * @param bytes - A byte count.
 * @returns For example `62.4 MB`, or `-` when unknown.
 */
function mb(bytes: number | undefined): string {
  return bytes === undefined ? '-' : `${(bytes / 1e6).toFixed(1)} MB`;
}
