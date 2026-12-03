#!/usr/bin/env node
// The `untainer` command.
import { styleText } from 'node:util';
import { cancel } from '@clack/prompts';
import { defineCommand, runMain, type CommandDef } from 'citty';
import { isUntainerError } from '../core/errors.ts';
import { buildCommand, EXAMPLES, inspectCommand, runCommand } from './commands.ts';
import { exitCodeFor } from './exit.ts';
import { renderUsage } from './usage.ts';

/**
 * Wrap a command so that an `UntainerError` ends the process with its exit code (1 user error,
 * 2 build or probe error, 3 VM error) and its message in the CLI's style, on stderr. citty's own
 * handler would print the stack and exit with 1 for every error.
 *
 * @param command - A command whose `run` may throw.
 * @returns The same command with a guarded `run`.
 */
function guarded<T extends CommandDef<any>>(command: T): T {
  const run = command.run;
  return {
    ...command,
    run: async (context) => {
      try {
        return await run?.(context);
      } catch (error) {
        if (!isUntainerError(error)) throw error;
        cancel(`${error.message} ${styleText('gray', `(${error.code})`)}`, {
          output: process.stderr,
        });
        process.exit(exitCodeFor(error.code));
      }
    },
  };
}

/**
 * Print a command's help, in the CLI's own layout instead of citty's.
 *
 * @param cmd - The command.
 * @param parent - Its parent command.
 * @returns A promise that settles once the help is written.
 */
async function showUsage(cmd: CommandDef<any>, parent?: CommandDef<any>): Promise<void> {
  process.stdout.write(`${await renderUsage(cmd, parent, EXAMPLES)}\n`);
}

const main = defineCommand({
  meta: {
    name: 'untainer',
    description: 'Containers on unkernel: OCI images as micro-images, run in Node or the browser',
  },
  subCommands: {
    build: guarded(buildCommand),
    run: guarded(runCommand),
    inspect: guarded(inspectCommand),
  },
});

await runMain(main, { showUsage });
