/** Why an address is blocked: the class of addresses it belongs to. */
export type BlockedClass =
  | 'unspecified'
  | 'loopback'
  | 'private'
  | 'shared'
  | 'link-local'
  | 'multicast'
  | 'reserved'
  | 'host';

/** A guest connection or UDP flow the policy refused. */
export interface BlockedConnection {
  transport: 'tcp' | 'udp';
  /** The address the guest asked for (a name only from a backend that dials names). */
  host: string;
  port: number;
  /** The address that was blocked: `host`, or what the name resolved to. */
  address: string;
  /** Why. */
  reason: BlockedClass;
}

/** Options for `policyBackend()`. */
export interface NetPolicyOptions {
  /**
   * Block what is not the internet: loopback, this host's own addresses, private, shared
   * (100.64.0.0/10), link-local (169.254.0.0/16, cloud metadata at 169.254.169.254) and the
   * IPv6 equivalents, multicast and reserved ranges. Default true; false lets everything through.
   */
  private?: boolean;
  /** Gets every connection the policy refuses. */
  onBlocked?: (blocked: BlockedConnection) => void;
}

/** What the policy needs from the host: Node's resolver and interfaces, or a test's. */
export interface NetPolicyHost {
  /** Every address a name resolves to, IPv4 and IPv6. */
  lookup(name: string): Promise<string[]>;
  /** This host's own addresses, read at each connection (interfaces come and go). */
  ownAddresses(): string[];
}

/** One guest connection or UDP flow, as unkernel's policy gets it. */
export interface NetFlow {
  transport: 'tcp' | 'udp';
  host: string;
  port: number;
}

/** The policy's answer: true to connect, false to refuse, or the address to dial instead. */
export type NetVerdict = boolean | { host: string };
