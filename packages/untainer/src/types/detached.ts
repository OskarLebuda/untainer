/** Where a container run with `untainer run -d` is. */
export type DetachedPhase = 'starting' | 'running' | 'ready' | 'exited';

/**
 * The state file of a container run with `untainer run -d`: what `ps`, `stop` and `logs` read.
 * The `untainer run` process in the background that holds the container's VM writes it.
 */
export interface DetachedState {
  name: string;
  /** The image as given to `run`. */
  image: string;
  /** The background `untainer run` process. */
  pid: number;
  phase: DetachedPhase;
  /** ISO time. */
  startedAt: string;
  /** ISO time, once exited. */
  endedAt?: string;
  /** Published ports, as `http://127.0.0.1:8080/ → 80`. */
  ports: string[];
  /** The exit code, once exited: the container's, or the CLI's for an error before it ran. */
  exitCode?: number;
  /** Why it could not run, for an error before the container ran. */
  error?: string;
}
