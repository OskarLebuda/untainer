import { stripVTControlCharacters } from 'node:util';
import { defineCommand } from 'citty';
import { describe, expect, test } from 'vite-plus/test';
import { buildCommand, EXAMPLES, runCommand } from '../src/cli/commands.ts';
import { exitCodeFor } from '../src/cli/exit.ts';
import { renderUsage } from '../src/cli/usage.ts';

const root = defineCommand({
  meta: { name: 'untainer', description: 'Containers on unkernel' },
  subCommands: { build: buildCommand, run: runCommand },
});

/**
 * Render help without colour codes.
 *
 * @param cmd - The command.
 * @param parent - Its parent.
 * @returns The help as plain text.
 */
async function help(
  cmd: Parameters<typeof renderUsage>[0],
  parent?: Parameters<typeof renderUsage>[1],
): Promise<string> {
  return stripVTControlCharacters(await renderUsage(cmd, parent, EXAMPLES));
}

describe('help', () => {
  test('lists the commands with a guide down the side', async () => {
    expect(await help(root)).toMatchInlineSnapshot(`
      "┌  untainer
      │  Containers on unkernel
      │
      ◇  Usage
      │  untainer <command>
      │
      ◇  Commands
      │  build    Build a micro-image from an OCI image in a registry
      │  run      Run an image directory or an OCI reference (built into the cache first)
      │
      ◇  Examples
      │  untainer build postgres:17-alpine -o ./images/postgres
      │  untainer run ./images/postgres
      │  untainer inspect ./images/postgres
      │
      └  Run untainer <command> --help for a command's options."
    `);
  });

  test('aligns the options of a command in one column', async () => {
    expect(await help(runCommand, root)).toMatchInlineSnapshot(`
      "┌  untainer run
      │  Run an image directory or an OCI reference (built into the cache first)
      │
      ◇  Usage
      │  untainer run [options] <image>
      │
      ◇  Arguments
      │  image    Image directory or reference (required)
      │
      ◇  Options
      │  -e, --env <KEY=VALUE>    Add to the environment (repeatable)
      │      --name <name>        Container name
      │  -u, --user <user>        user, uid, user:group or uid:gid
      │  -w, --workdir <dir>      Working directory
      │      --no-init            Run the command itself as PID 1
      │      --memory <MiB>       Guest memory (default: 1024)
      │
      ◇  Examples
      │  untainer run ./images/postgres -e POSTGRES_PASSWORD=dev
      │  untainer run node:24-alpine -u node -- node -e "console.log(1)"
      │
      └  Docs: https://untainer.dev"
    `);
  });
});

describe('exit codes', () => {
  test.each([
    ['ERR_MANIFEST', 1],
    ['ERR_UNSUPPORTED', 1],
    ['ERR_REGISTRY', 2],
    ['ERR_PROBE_TIMEOUT', 2],
    ['ERR_VM', 3],
  ] as const)('%s exits with %i', (code, exit) => {
    expect(exitCodeFor(code)).toBe(exit);
  });
});
