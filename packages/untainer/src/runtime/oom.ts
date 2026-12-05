import type { OomKill } from '../types/oom.ts';

/** Console lines kept to tell whether the guest ran out of memory just before it stopped answering. */
const TAIL_LINES = 200;
// not anchored: a kernel line may follow what the shell printed on the same console line
const KILL = /Out of memory: Killed process (\d+) \(([^)]*)\).*?oom_score_adj:(-?\d+)/;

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
  readonly #tail: string[] = [];
  readonly #waiters = new Set<() => void>();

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
      this.#tail.push(line);
      if (this.#tail.length > TAIL_LINES) this.#tail.shift();
      const m = KILL.exec(line);
      if (!m) continue;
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
   * The first kill after the first `since` kills that `match` accepts, waiting for it up to `ms`:
   * the console and the end of a process reach the host on different channels, so the line may
   * come a little after the end.
   *
   * @param since - Kills to skip (the count when a container started).
   * @param match - Which kill is wanted.
   * @param ms - How long to wait for one that has not come yet.
   * @returns The kill, or undefined.
   */
  async killAfter(
    since: number,
    match: (kill: OomKill) => boolean,
    ms: number,
  ): Promise<OomKill | undefined> {
    /**
     * The wanted kill among those so far.
     *
     * @returns It, or undefined.
     */
    const find = (): OomKill | undefined => this.kills.slice(since).find(match);
    const found = find();
    if (found || ms <= 0) return found;
    return new Promise((resolve) => {
      /**
       * Settle once a matching kill came, or the time ran out.
       *
       * @returns Nothing.
       */
      const check = (): void => {
        const kill = find();
        if (!kill && Date.now() < deadline) return;
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(kill);
      };
      const deadline = Date.now() + ms;
      const timer = setTimeout(check, ms);
      this.#waiters.add(check);
    });
  }
}
