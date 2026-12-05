/** A process the guest kernel killed because memory ran out, as its console line tells it. */
export interface OomKill {
  /** From `Out of memory:` on, for example `Out of memory: Killed process 119 (awk) ...`. */
  line: string;
  /** The process, as the VM numbers it. */
  pid: number;
  /** Its command name, at most 15 characters. */
  name: string;
  /** Its `oom_score_adj`: the tag of the container it ran in, or 0 outside containers. */
  adj: number;
}
