#!/usr/bin/env node
// The `untainer` command. Usage: `untainer --help`.
import { isUntainerError } from '../core/errors.ts';
import { buildMain, inspectMain, runMain } from './commands.ts';
import { exitCodeFor } from './exit.ts';
import { USAGE } from './usage.ts';

const COMMANDS: Record<string, (argv: string[]) => Promise<void>> = {
  build: buildMain,
  run: runMain,
  inspect: inspectMain,
};

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === '-h') {
  process.stdout.write(`${USAGE}\n`);
  process.exit(command ? 0 : 1);
}
const main = COMMANDS[command];
if (!main) {
  process.stderr.write(`untainer: unknown command ${command}\n\n${USAGE}\n`);
  process.exit(1);
}
try {
  await main(rest);
} catch (error) {
  if (!isUntainerError(error)) throw error;
  process.stderr.write(`untainer: ${error.message}\n`);
  process.exit(exitCodeFor(error.code));
}
