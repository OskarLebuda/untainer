#!/usr/bin/env node
// The `untainer` command.
import { defineCommand, runMain, type CommandDef } from 'citty';
import { isUntainerError } from '../core/errors.ts';
import { buildCommand, inspectCommand, runCommand } from './commands.ts';
import { exitCodeFor } from './exit.ts';

/**
 * Wrap a command so that an `UntainerError` ends the process with its exit code (1 user error,
 * 2 build or probe error, 3 VM error) and a one-line message. citty's own handler would print the
 * stack and exit with 1 for every error.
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
        console.error(`untainer: ${error.message}`);
        process.exit(exitCodeFor(error.code));
      }
    },
  };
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

await runMain(main);
