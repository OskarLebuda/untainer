import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { defineCommand } from 'citty';
import { build, defaultCacheDir } from '../build/build.ts';
import { UntainerError } from '../core/errors.ts';
import { parseManifest } from '../core/manifest.ts';
import { createRuntime, loadImage } from '../node.ts';
import type { Image } from '../types/image.ts';
import type { LayerIndex } from '../types/pack.ts';

/** `untainer build`: an OCI image to a micro-image directory. */
export const buildCommand = defineCommand({
  meta: { name: 'build', description: 'Build a micro-image from an OCI image in a registry' },
  args: {
    ref: {
      type: 'positional',
      required: true,
      description: 'Image reference, such as postgres:17-alpine',
    },
    out: {
      type: 'string',
      alias: 'o',
      description: 'Output directory (default: ./<name>[-<tag>])',
    },
    'chunk-size': {
      type: 'string',
      description: 'Chunk size in bytes, or with k or m (default 256k)',
    },
    probe: { type: 'string', description: 'Readiness probe to record, such as tcp:5432' },
    mirror: {
      type: 'string',
      description: 'Docker Hub mirror to use when Docker Hub answers 429 (repeatable)',
    },
    json: { type: 'boolean', description: 'Print the result as JSON' },
  },
  /**
   * Build the image and print where it went, how long each step took and how big it is.
   *
   * @param context - The parsed arguments.
   * @returns A promise that settles once the image is written.
   * @throws {UntainerError} From the build.
   */
  async run(context) {
    const { args } = context;
    const ref = String(args.ref);
    const outDir = args.out ? String(args.out) : defaultOutDir(ref);
    const result = await build(ref, {
      outDir,
      chunkSize: args['chunk-size'] ? parseSize(String(args['chunk-size'])) : undefined,
      probe: args.probe ? String(args.probe) : undefined,
      mirrors: list(args.mirror),
    });
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            dir: result.dir,
            timings: result.timings,
            sizes: result.sizes,
            manifest: result.manifest,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(`built ${result.manifest.source?.ref ?? ref} into ${result.dir}`);
    console.log(
      `  steps (ms): ${Object.entries(result.timings)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
    );
    const { ociCompressed, image, chunksCompressed } = result.sizes;
    console.log(
      `  sizes: OCI layers ${mb(ociCompressed)}, erofs ${mb(image)}, chunks ${mb(chunksCompressed)}`,
    );
  },
});

/** `untainer run`: start a container and stream its output until it exits. */
export const runCommand = defineCommand({
  meta: {
    name: 'run',
    description: 'Run an image directory or an OCI reference (built into the cache first)',
  },
  args: {
    image: { type: 'positional', required: true, description: 'Image directory or reference' },
    env: { type: 'string', alias: 'e', description: 'KEY=VALUE for the environment (repeatable)' },
    name: { type: 'string', description: 'Container name' },
    user: { type: 'string', alias: 'u', description: 'user, uid, user:group or uid:gid' },
    workdir: { type: 'string', alias: 'w', description: 'Working directory' },
    init: {
      type: 'boolean',
      default: true,
      description: 'Run an init as PID 1',
      negativeDescription: 'Run the command as PID 1',
    },
    memory: { type: 'string', description: 'Guest memory in MiB (default 1024)' },
  },
  /**
   * Run the container with its output on this terminal; Ctrl-C stops it. The process exits with
   * the container's exit code.
   *
   * @param context - The parsed arguments and the raw ones (the command follows `--`).
   * @returns A promise that settles once the container and the VM are gone.
   * @throws {UntainerError} From loading, building or running.
   */
  async run(context) {
    const { args, rawArgs } = context;
    const dash = rawArgs.indexOf('--');
    const cmd = dash >= 0 ? rawArgs.slice(dash + 1) : undefined;
    const image = await resolveImage(String(args.image));
    const rt = await createRuntime({
      images: [image],
      memoryMiB: args.memory ? Number(args.memory) : undefined,
    });
    try {
      const env = Object.fromEntries(
        list(args.env).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]),
      );
      const container = await rt.run(image, {
        name: args.name ? String(args.name) : undefined,
        user: args.user ? String(args.user) : undefined,
        workdir: args.workdir ? String(args.workdir) : undefined,
        init: args.init !== false,
        env,
        ...(cmd && cmd.length > 0 ? { cmd } : {}),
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
  },
});

/** `untainer inspect`: what an image directory holds. */
export const inspectCommand = defineCommand({
  meta: {
    name: 'inspect',
    description: 'Show the layers, sizes and configuration of an image directory',
  },
  args: {
    dir: { type: 'positional', required: true, description: 'Image directory' },
    json: { type: 'boolean', description: 'Print as JSON' },
  },
  /**
   * Read the manifest and the layer indexes and add up what the chunks take on disk.
   *
   * @param context - The parsed arguments.
   * @returns A promise that settles once the report is printed.
   * @throws {UntainerError} `ERR_SCHEMA` or `ERR_MANIFEST` for an invalid manifest.
   */
  async run(context) {
    const { args } = context;
    const dir = resolve(String(args.dir));
    const text = await readFile(join(dir, 'manifest.json'), 'utf8').catch((error: Error) => {
      throw new UntainerError('ERR_IMAGE_NOT_FOUND', `no image at ${dir}: ${error.message}`, {
        cause: error,
      });
    });
    const manifest = parseManifest(JSON.parse(text));
    const layers = await Promise.all(
      manifest.layers.map(async (layer) => {
        const index = JSON.parse(
          await readFile(join(dir, 'layers', `${layer.digest.slice(7)}.json`), 'utf8'),
        ) as LayerIndex;
        const stored = index.chunks.filter((h): h is string => h !== null);
        let compressed = 0;
        for (const hash of stored)
          compressed += (await stat(join(dir, 'chunks', hash.slice(0, 2), `${hash}.zst`))).size;
        return {
          ...layer,
          chunkSize: index.chunkSize,
          chunks: index.chunks.length,
          storedChunks: stored.length,
          compressedBytes: compressed,
        };
      }),
    );
    const files = (await readdir(join(dir, 'chunks'), { recursive: true })).filter((f) =>
      String(f).endsWith('.zst'),
    ).length;
    if (args.json) {
      console.log(JSON.stringify({ dir, manifest, layers, chunkFiles: files }, null, 2));
      return;
    }
    console.log(
      `${manifest.name}${manifest.tag ? `:${manifest.tag}` : ''}  (schema ${manifest.schema}, ${manifest.arch})`,
    );
    if (manifest.source)
      console.log(
        `  source: ${manifest.source.ref}${manifest.source.digest ? ` @ ${manifest.source.digest}` : ''}`,
      );
    for (const l of layers) {
      console.log(
        `  layer ${l.role} ${l.digest.slice(0, 19)}  ${mb(l.size)} erofs, ${l.storedChunks}/${l.chunks} chunks of ${l.chunkSize / 1024} KiB stored, ${mb(l.compressedBytes)} compressed`,
      );
    }
    const c = manifest.config;
    console.log(
      `  command: ${JSON.stringify([...c.entrypoint, ...c.cmd])}  user ${c.user}  workdir ${c.workdir}`,
    );
    if (c.ports.length > 0) console.log(`  ports: ${c.ports.join(', ')}`);
    if (manifest.profile?.probe) console.log(`  probe: ${manifest.profile.probe}`);
  },
});

/**
 * Load an image directory, or build a reference into the cache first and load that.
 *
 * @param arg - A directory with `manifest.json`, or an image reference.
 * @returns The image.
 * @throws {UntainerError} From loading or building.
 */
async function resolveImage(arg: string): Promise<Image> {
  if (existsSync(join(arg, 'manifest.json'))) return loadImage(arg);
  const dir = join(defaultCacheDir(), 'images', arg.replace(/[^a-zA-Z0-9._-]/g, '_'));
  if (!existsSync(join(dir, 'manifest.json'))) {
    console.error(`building ${arg} into ${dir}`);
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
 * The default output directory for a reference: the image name and tag in the current directory.
 *
 * @param ref - An image reference.
 * @returns For example `./postgres-17-alpine`.
 */
function defaultOutDir(ref: string): string {
  const last = ref.replace(/@.*$/, '').split('/').pop() ?? 'image';
  return resolve(last.replace(':', '-'));
}

/**
 * Parse a size such as `256k`, `1m` or `65536`.
 *
 * @param text - The size.
 * @returns Bytes.
 * @throws {Error} For anything that is not a positive size.
 */
function parseSize(text: string): number {
  const m = /^(\d+)([km]?)$/i.exec(text.trim());
  if (!m) throw new Error(`invalid size ${text}`);
  return (
    Number(m[1]) *
    (m[2]!.toLowerCase() === 'k' ? 1024 : m[2]!.toLowerCase() === 'm' ? 1024 * 1024 : 1)
  );
}

/**
 * Normalise a repeatable string option.
 *
 * @param value - What citty parsed: nothing, one string or several.
 * @returns The values as an array.
 */
function list(value: unknown): string[] {
  if (value === undefined || value === false) return [];
  return (Array.isArray(value) ? value : [value]).map(String);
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
