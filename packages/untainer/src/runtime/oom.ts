import { UntainerError } from '../core/errors.ts';
import type { OomKill } from '../types/oom.ts';

/**
 * An out-of-memory line counts as recent while fewer console lines than this followed it, and for
 * as long as `RECENT_MS`: enough for the kernel's report of a kill (call trace, memory, tasks).
 */
const RECENT_LINES = 200;
/** Milliseconds an out-of-memory line counts as recent: a command the guest does not answer fails after 30 s. */
const RECENT_MS = 120_000;
// not anchored: a kernel line may follow what the shell printed on the same console line
const KILL = /Out of memory: Killed process (\d+) \(([^)]*)\).*?oom_score_adj:(-?\d+)/;
const OOM = /\S+ invoked oom-killer:.*|Out of memory: Killed process .*/;
/** The memory guard's line right before it asks the kernel to kill (`unc-helper guard`). */
const GUARD_MARK = /unc-guard: .*asking the kernel to kill/;
/** Milliseconds new guest commands wait after the kill line that follows the guard's mark. */
const GATE_AFTER_KILL = 1000;
/** Milliseconds they wait at most after the mark, if no kill line follows. */
const GATE_MAX = 5000;

/**
 * Reads the guest's console on the host for what the kernel says about memory running out. It
 * needs nothing from the guest: after an out-of-memory kill the guest may not have the memory to
 * start a process, so asking it (`dmesg`) can fail or make things worse.
 */
export class ConsoleWatch {
  /** Every kill line so far, oldest first. */
  readonly kills: OomKill[] = [];
  readonly #decoder = new TextDecoder();
  #rest = '';
  /** The last out-of-memory line, when it came, and how many lines followed it. */
  #lastOom: { line: string; at: number; after: number } | undefined;
  readonly #waiters = new Set<() => void>();
  /** Until when new guest commands wait: from the guard's mark to its kill and a little after. */
  #gateUntil = 0;

  /**
   * Take console output as it comes.
   *
   * @param bytes - A chunk of the console, cut anywhere.
   * @returns Nothing.
   */
  feed(bytes: Uint8Array): void {
    this.#rest += this.#decoder.decode(bytes, { stream: true });
    const lines = this.#rest.split('\n');
    this.#rest = lines.pop()!;
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (GUARD_MARK.test(line)) this.#gateUntil = Date.now() + GATE_MAX;
      const oom = OOM.exec(line);
      if (oom) this.#lastOom = { line: oom[0], at: Date.now(), after: 0 };
      else if (this.#lastOom) this.#lastOom.after++;
      const m = KILL.exec(line);
      if (!m) continue;
      if (this.#gateUntil > Date.now()) this.#gateUntil = Date.now() + GATE_AFTER_KILL;
      this.kills.push({
        line: line.slice(m.index),
        pid: Number(m[1]),
        name: m[2]!,
        adj: Number(m[3]),
      });
      for (const wake of this.#waiters) wake();
    }
  }

  /**
   * Wait while the memory guard is killing: from its mark on the console ("unc-guard: ... asking
   * the kernel to kill") until 1 s after the kill line that follows, 5 s at most. A guest
   * command started meanwhile may never be answered (`docs/findings.md`).
   *
   * @returns A promise that settles once new commands may start.
   */
  async gate(): Promise<void> {
    for (;;) {
      const left = this.#gateUntil - Date.now();
      if (left <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
    }
  }

  /**
   * The kernel's last line about memory running out, while it is recent (fewer than 200 lines and
   * 120 s ago): who invoked the out-of-memory killer, or what it killed.
   *
   * @returns The line from its kernel message on, or undefined.
   */
  recentOom(): string | undefined {
    const last = this.#lastOom;
    if (!last || last.after >= RECENT_LINES || Date.now() - last.at > RECENT_MS) return undefined;
    return last.line;
  }

  /**
   * Wait until the console has said nothing about memory running out for `ms`, or `max` has
   * passed: a guest still out of memory is best not asked to start a process.
   *
   * @param ms - How long it has to be quiet.
   * @param max - How long to wait at most.
   * @returns A promise that settles then.
   */
  async quiet(ms: number, max: number): Promise<void> {
    const deadline = Date.now() + max;
    for (;;) {
      const since = Date.now() - (this.#lastOom?.at ?? 0);
      const left = Math.min(ms - since, deadline - Date.now());
      if (left <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, left));
    }
  }

  /**
   * The kills after the first `since` that `match` accepts, waiting up to `ms` for the first of
   * them: the console and the end of a process reach the host on different channels, so the line
   * may come a little after the end.
   *
   * @param since - Kills to skip (the count when a container started).
   * @param match - Which kills are wanted.
   * @param ms - How long to wait when none has come yet.
   * @returns The kills, oldest first; empty when none came in time.
   */
  async killsAfter(
    since: number,
    match: (kill: OomKill) => boolean,
    ms: number,
  ): Promise<OomKill[]> {
    /**
     * The wanted kills among those so far.
     *
     * @returns Them.
     */
    const find = (): OomKill[] => this.kills.slice(since).filter(match);
    const found = find();
    if (found.length || ms <= 0) return found;
    return new Promise((resolve) => {
      /**
       * Settle once a wanted kill came, or the time ran out.
       *
       * @returns Nothing.
       */
      const check = (): void => {
        const kills = find();
        if (!kills.length && Date.now() < deadline) return;
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(kills);
      };
      const deadline = Date.now() + ms;
      const timer = setTimeout(check, ms);
      this.#waiters.add(check);
    });
  }
}

/**
 * The error for a guest that did not run or start a command: `ERR_OOM` when the console's recent
 * lines say memory ran out (the guest then often cannot start a process, and its terminal server
 * does not answer), else `ERR_VM`.
 *
 * @param what - What the guest did not do, such as `run a command`.
 * @param error - What unkernel threw.
 * @param watch - The VM's console.
 * @param memoryMiB - The VM's memory, for the message.
 * @returns The error.
 */
export function guestFailure(
  what: string,
  error: unknown,
  watch: ConsoleWatch,
  memoryMiB: number,
): UntainerError {
  const message = error instanceof Error ? error.message : String(error);
  const oom = watch.recentOom();
  if (oom) {
    return new UntainerError(
      'ERR_OOM',
      `the VM stopped answering after it ran out of memory (${oom}): the guest did not ${what} ` +
        `(${message}). The VM has ${memoryMiB} MiB shared by all its containers; give it more ` +
        `with createRuntime({ memoryMiB }) (untainer run --memory).`,
      { cause: error },
    );
  }
  return new UntainerError('ERR_VM', `the guest did not ${what}: ${message}`, { cause: error });
}
