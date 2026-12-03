/** A readiness check for a container. */
export type Probe =
  /** A TCP connection to the port on the guest's loopback succeeds. */
  | { type: 'tcp'; port: number }
  /** An HTTP GET to the port and path answers with a 2xx status. */
  | { type: 'http'; port: number; path: string }
  /** The command, run in the container, exits with 0. */
  | { type: 'exec'; command: string[] };
