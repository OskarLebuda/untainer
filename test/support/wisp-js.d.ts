// The part of the wisp server (@mercuryworkshop/wisp-js, which ships no types) that the tests and
// the guide's example use.
declare module '@mercuryworkshop/wisp-js/server' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  /** The server: one set of options for the process, and the handler for a WebSocket upgrade. */
  export const server: {
    options: {
      hostname_blacklist: RegExp[] | null;
      hostname_whitelist: RegExp[] | null;
      port_blacklist: Array<number | [number, number]> | null;
      port_whitelist: Array<number | [number, number]> | null;
      allow_direct_ip: boolean;
      allow_private_ips: boolean;
      allow_loopback_ips: boolean;
      allow_udp_streams: boolean;
      allow_tcp_streams: boolean;
      dns_method: 'lookup' | 'resolve' | ((name: string) => Promise<string>);
    };
    routeRequest(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  };

  /** The server's log: levels, and which of them are printed. */
  export const logging: {
    DEBUG: number;
    INFO: number;
    WARN: number;
    ERROR: number;
    NONE: number;
    set_level(level: number): void;
  };
}
