import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build, defaultCacheDir } from '../build/build.ts';
import { UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import { createRuntime, loadImage, resolveReference } from '../node.ts';
import type { BuildProgress } from '../types/build.ts';
import type { Image } from '../types/image.ts';
import type { LayerIndex } from '../types/pack.ts';
import type { Help } from '../types/cli.ts';
import { paint, renderHelp } from './style.ts';
import { StatusLine } from './status.ts';
import { BUILD_HELP, INSPECT_HELP, RUN_HELP } from './usage.ts';

/** Each build step while it runs, and once it is done. */
const STEPS: Record<BuildProgress['step'], [running: string, done: string]> = {
  resolve: ['Resolving image', 'Resolved image'],
  download: ['Fetching layers', 'Fetched layers'],
  build: ['Building erofs image', 'Built erofs image'],
  pack: ['Packing chunks', 'Packed chunks'],
};

/**
 * `untainer build`: an OCI image to a micro-image directory.
 *
 * @param argv - The arguments after `build`.
 * @returns A promise that settles once the image is written.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for bad arguments, and what the build throws.
 */
export async function buildMain(argv: string[]): Promise<void> {
  const { values, positionals } = parse(argv, BUILD_HELP, {
    out: { type: 'string', short: 'o' },
    'chunk-size': { type: 'string' },
    'zstd-level': { type: 'string' },
    probe: { type: 'string' },
    memory: { type: 'string' },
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
    mirrors: values.mirror,
    onProgress: values.json ? undefined : buildReporter(),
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
    ['OCI layers', mb(ociCompressed)],
    ['erofs image', mb(image)],
    [
      'chunks',
      `${mb(chunksCompressed)} ${paint('gray', `(${result.manifest.layers.length} layer, zstd)`, process.stderr)}`,
    ],
    ['output', paint('cyan', relativeDir(result.dir), process.stderr)],
  ];
  for (const [label, value] of rows)
    note(`  ${paint('bold', label.padEnd(13), process.stderr)}${value}`);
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
  });
  const image = await resolveImage(single(positionals, 'IMAGE', RUN_HELP));
  const env: Record<string, string> = {};
  for (const kv of values.env ?? []) {
    const at = kv.indexOf('=');
    if (at <= 0) throw new UntainerError('ERR_UNSUPPORTED', `--env needs KEY=VALUE, got ${kv}`);
    env[kv.slice(0, at)] = kv.slice(at + 1);
  }
  const rt = await createRuntime({
    images: [image],
    memoryMiB: values.memory ? Number(values.memory) : undefined,
  });
  try {
    const container = await rt.run(image, {
      name: values.name,
      user: values.user,
      workdir: values.workdir,
      init: !values['no-init'],
      env,
      ...(cmd.length > 0 ? { cmd } : {}),
    });
    /**
     * Stop the container when the user presses Ctrl-C or the process is asked to end.
     *
     * @returns Nothing; the stop finishes in the background.
     */
    const interrupt = () => void container.stop();
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    await Promise.all([
      pipeLines(container.logs({ stream: 'stdout' }), process.stdout),
      pipeLines(container.logs({ stream: 'stderr' }), process.stderr),
    ]);
    const status = await container.wait();
    process.exitCode = status.exitCode ?? 128 + (status.signal ?? 0);
  } finally {
    await rt.shutdown({ timeout: 2000 });
  }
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
      const stored = index.chunks.filter((h): h is string => h !== null);
      let compressed = 0;
      for (const hash of stored) {
        compressed += (await stat(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))).size;
      }
      return {
        ...layer,
        chunkSize: index.chunkSize,
        chunks: index.chunks.length,
        storedChunks: stored.length,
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
      ['chunks', `${l.storedChunks} of ${l.chunks} stored, ${l.chunkSize / 1024} KiB each`],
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
 * @returns The image.
 * @throws {UntainerError} From loading or building.
 */
async function resolveImage(arg: string): Promise<Image> {
  if (existsSync(join(arg, 'manifest.json'))) return loadImage(arg);
  if (await resolveReference(arg)) return loadImage(arg);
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
