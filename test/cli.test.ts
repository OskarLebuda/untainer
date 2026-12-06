import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, test } from 'vite-plus/test';
import { exitCodeFor } from '../src/cli/exit.ts';

const CLI = new URL('../src/cli/index.ts', import.meta.url).pathname;

/**
 * Run the CLI from source.
 *
 * @param args - Its arguments.
 * @returns Exit status, stdout and stderr.
 */
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('the cli', () => {
  test('prints its usage with --help and for each command', () => {
    expect(execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' })).toContain(
      'Usage: untainer <COMMAND> [OPTIONS]',
    );
    for (const command of ['build', 'run', 'inspect']) {
      expect(cli(command, '--help')).toMatchObject({
        status: 0,
        stdout: expect.stringContaining(`Usage: untainer ${command} <`),
      });
    }
  });

  test('takes --warm alone or =auto, and refuses another value', () => {
    expect(cli('run', '--warm=later', '/no/such/image')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('--warm takes no value, or =auto; not later'),
    });
  });

  test('refuses an unknown command, an unknown option and a missing argument with exit code 1', () => {
    expect(cli('frobnicate')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("unknown command 'frobnicate'"),
    });
    expect(cli('inspect', '--bogus', 'x')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("Unknown option '--bogus'"),
    });
    expect(cli('build')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('expected one REF'),
    });
    expect(cli('run', '--net=lan', '/no/such/image')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('--net takes no value, or =all; not lan'),
    });
    expect(cli('inspect', '/no/such/image')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('no image at /no/such/image'),
    });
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
