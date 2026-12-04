#!/usr/bin/env node
// The `untainer` command. Usage: `untainer --help`.
import { isUntainerError } from '../core/errors.ts';
import {
  baseMain,
  benchMain,
  buildMain,
  imagesMain,
  inspectMain,
  logsMain,
  psMain,
  pruneMain,
  runMain,
  serveMain,
  stopMain,
  upMain,
} from './commands.ts';
import { exitCodeFor } from './exit.ts';
import { paint, renderHelp } from './style.ts';
import { HELP } from './usage.ts';

const COMMANDS: Record<string, (argv: string[]) => Promise<void>> = {
  build: buildMain,
  base: baseMain,
  run: runMain,
  up: upMain,
  ps: psMain,
  logs: logsMain,
  stop: stopMain,
  inspect: inspectMain,
  images: imagesMain,
  prune: pruneMain,
  serve: serveMain,
  bench: benchMain,
};

/**
 * Print an error the way the rest of the CLI prints, on stderr.
 *
 * @param message - What went wrong.
 * @returns Nothing.
 */
function fail(message: string): void {
  process.stderr.write(`${paint(['bold', 'red'], 'error:', process.stderr)} ${message}\n`);
}

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  process.stdout.write(`${renderHelp(HELP)}\n`);
  process.exit(command ? 0 : 1);
}
const main = COMMANDS[command];
if (!main) {
  fail(
    `unknown command '${command}'\n\nUsage: ${HELP.usage}\nRun 'untainer --help' for the commands.`,
  );
  process.exit(1);
}
try {
  await main(rest);
} catch (error) {
  if (!isUntainerError(error)) throw error;
  fail(error.message);
  process.exit(exitCodeFor(error.code));
}
