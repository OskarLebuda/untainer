import type { Help } from '../types/cli.ts';
import { paint } from './style.ts';

const HELP_OPTION: [string, string] = ['-h, --help', 'Print help'];

/** `untainer --help`. */
export const HELP: Help = {
  title: 'untainer - Containers on unkernel',
  usage: 'untainer <COMMAND> [OPTIONS]',
  description: [
    'OCI images as lazily loaded micro-images, run as containers in an unkernel VM.',
    'No Docker, no server: a micro-image is a directory of static files any CDN can serve.',
  ],
  commands: [
    ['build', 'Build a micro-image from an OCI image in a registry'],
    ['run', 'Run an image directory or a reference in a container'],
    ['inspect', 'Show the layers, sizes and configuration of an image'],
  ],
  options: [HELP_OPTION],
  examples: [
    'untainer build postgres:17-alpine',
    'untainer run dist/postgres-17-alpine -e POSTGRES_PASSWORD=dev',
    'untainer run node:24-alpine -u node -- node -e "console.log(1)"',
  ],
  notes: [`${paint(['bold', 'blue'], 'Documentation:')} https://untainer.dev`],
};

/** `untainer build --help`. */
export const BUILD_HELP: Help = {
  title: 'Build a micro-image from an OCI image in a registry',
  usage: 'untainer build <REF> [OPTIONS]',
  description: [
    'Takes the linux/arm64 variant of REF, merges its layers into one erofs image in an unkernel VM',
    '(no distro image, no network in the guest) and writes manifest.json, layers/ and chunks/ to DIR.',
    'Layers are cached by digest in ~/.cache/untainer, so the next build of the image downloads nothing.',
  ],
  arguments: [['<REF>', 'Image reference: postgres:17-alpine, ghcr.io/org/app:v1, app@sha256:...']],
  options: [
    ['-o, --out <DIR>', 'Output directory (default: dist/<name>-<tag>)'],
    ['--chunk-size <SIZE>', 'Bytes per chunk, or with k or m (default: 256k)'],
    [
      '--zstd-level <N>',
      'zstd level 1-22 (default: 3; 19: ~14% smaller, far slower, for publishing)',
    ],
    ['--probe <PROBE>', 'Readiness probe to record: tcp:<port>, http:<port><path>, exec:<command>'],
    ['--memory <MiB>', 'Guest memory the image needs, to record (runtimes default to it)'],
    ['--mirror <URL>', 'Docker Hub mirror for when Docker Hub answers 429 (repeatable)'],
    ['--json', 'Print the result as JSON'],
    HELP_OPTION,
  ],
  examples: [
    'untainer build node:24-alpine',
    'untainer build ghcr.io/org/app:v1 -o ./app --probe http:8080/health',
    'untainer build postgres:17-alpine --chunk-size 128k --json',
    'untainer build ghcr.io/org/app:v1 -o ./publish/app --zstd-level 19',
  ],
};

/** `untainer run --help`. */
export const RUN_HELP: Help = {
  title: 'Run an image directory or a reference in a container',
  usage: 'untainer run <IMAGE> [OPTIONS] [-- <COMMAND>...]',
  description: [
    "Streams the container's output until it exits; Ctrl-C stops it. untainer exits with the",
    "container's exit code. Its own messages go to stderr, so the container's stdout can be piped.",
  ],
  arguments: [
    [
      '<IMAGE>',
      'Image directory, gh:/npm:/https:// micro-image, or an OCI reference (built first)',
    ],
    ['<COMMAND>...', "Replaces the image's command"],
  ],
  options: [
    ['-e, --env <KEY=VALUE>', 'Add to the environment (repeatable)'],
    ['--name <NAME>', 'Container name'],
    ['-u, --user <USER>', "user, uid, user:group or uid:gid (default: the image's)"],
    ['-w, --workdir <DIR>', "Working directory (default: the image's)"],
    ['--no-init', "Run the command itself as PID 1, without untainer's init"],
    ['--memory <MiB>', "Guest memory (default: the image's profile.memoryMiB, else 1024)"],
    HELP_OPTION,
  ],
  examples: [
    'untainer run dist/postgres-17-alpine -e POSTGRES_PASSWORD=dev',
    'untainer run node:24-alpine -u node -- node -e "console.log(process.version)"',
    'untainer run gh:user/images/postgres-17#v1 -e POSTGRES_PASSWORD=dev',
  ],
};

/** `untainer inspect --help`. */
export const INSPECT_HELP: Help = {
  title: 'Show the layers, sizes and configuration of an image',
  usage: 'untainer inspect <DIR> [OPTIONS]',
  arguments: [['<DIR>', 'Image directory']],
  options: [['--json', 'Print the manifest and the layer sizes as JSON'], HELP_OPTION],
  examples: ['untainer inspect dist/postgres-17-alpine'],
};
