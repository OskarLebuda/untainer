import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultCacheDir } from '../build/build.ts';
import { UntainerError } from '../core/errors.ts';
import type { DetachedState } from '../types/detached.ts';

/**
 * The directory of the state files and output of containers run with `untainer run -d`.
 *
 * @returns `containers/` in the cache directory.
 */
export function containersDir(): string {
  return join(defaultCacheDir(), 'containers');
}

/**
 * The paths of a detached container's state file and output.
 *
 * @param name - The container.
 * @returns `state` (JSON) and `log`.
 */
export function detachedPaths(name: string): { state: string; log: string } {
  return {
    state: join(containersDir(), `${name}.json`),
    log: join(containersDir(), `${name}.log`),
  };
}

/**
 * Check a name for a detached container: it names files.
 *
 * @param name - The name.
 * @returns The name.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for one with other characters than letters, digits,
 *   `.`, `_` and `-`, or that starts with a dot or a dash.
 */
export function checkName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `a container name is letters, digits, ., _ and -, starting with a letter or a digit, not ${name}`,
    );
  }
  return name;
}

/**
 * A name for a detached container from its image: the image's own name, then `-2`, `-3`... while
 * a running container has it.
 *
 * @param ref - The image as given to `run`.
 * @returns The name.
 */
export async function nameFor(ref: string): Promise<string> {
  const last =
    ref
      .replace(/[#@].*$/, '')
      .replace(/\/+$/, '')
      .split('/')
      .at(-1) ?? '';
  const base =
    last
      .replace(/:.*$/, '')
      .replace(/[^a-zA-Z0-9_.-]/g, '-')
      .replace(/^[^a-zA-Z0-9]+/, '') || 'container';
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const state = await readState(name);
    if (!state || !isRunning(state)) return name;
  }
}

/**
 * Read a detached container's state file.
 *
 * @param name - The container.
 * @returns The state, or undefined when there is none (or it cannot be read).
 */
export async function readState(name: string): Promise<DetachedState | undefined> {
  try {
    return JSON.parse(await readFile(detachedPaths(name).state, 'utf8')) as DetachedState;
  } catch {
    return undefined;
  }
}

/**
 * Write a detached container's state file whole, atomically: a reader never sees half of it.
 *
 * @param state - The state.
 * @returns A promise that settles once it is written.
 */
export async function writeState(state: DetachedState): Promise<void> {
  const path = detachedPaths(state.name).state;
  await writeFile(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/**
 * Change some fields of a detached container's state file.
 *
 * @param name - The container.
 * @param patch - The fields.
 * @returns A promise that settles once it is written; nothing happens without a state file.
 */
export async function updateState(name: string, patch: Partial<DetachedState>): Promise<void> {
  const state = await readState(name);
  if (state) await writeState({ ...state, ...patch });
}

/**
 * The state files of all detached containers, oldest first.
 *
 * @returns Their states.
 */
export async function allStates(): Promise<DetachedState[]> {
  const names = existsSync(containersDir()) ? await readdir(containersDir()) : [];
  const states: DetachedState[] = [];
  for (const file of names.filter((n) => n.endsWith('.json'))) {
    const state = await readState(file.slice(0, -'.json'.length));
    if (state) states.push(state);
  }
  return states.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/**
 * Whether a process is alive.
 *
 * @param pid - The process.
 * @returns True while it runs (also when it belongs to another user).
 */
export function isAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether a detached container still runs: its state says so and its process is alive. A process
 * that died without writing its exit (killed with SIGKILL, the machine restarted) does not run.
 *
 * @param state - Its state.
 * @returns True while it runs.
 */
export function isRunning(state: DetachedState): boolean {
  return state.phase !== 'exited' && isAlive(state.pid);
}

/**
 * Remove a detached container's state file and output.
 *
 * @param name - The container.
 * @returns A promise that settles once they are gone.
 */
export async function removeDetached(name: string): Promise<void> {
  const { state, log } = detachedPaths(name);
  await Promise.all([rm(state, { force: true }), rm(log, { force: true })]);
}
