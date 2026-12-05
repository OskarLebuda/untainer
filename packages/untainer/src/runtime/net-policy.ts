// Which guest connections reach what: the address checks behind `policyBackend()`. Pure, so it
// works in a browser too; Node gives it its resolver and its interfaces.
import type {
  BlockedClass,
  NetFlow,
  NetPolicyHost,
  NetPolicyOptions,
  NetVerdict,
} from '../types/net.ts';

/** IPv4 ranges that are not the internet, as [first octets, prefix length, class]. */
const V4_BLOCKED: Array<[number[], number, BlockedClass]> = [
  // "this network": a connection to 0.0.0.0 reaches the host's own loopback (Linux, macOS)
  [[0], 8, 'unspecified'],
  [[127], 8, 'loopback'],
  [[10], 8, 'private'],
  [[172, 16], 12, 'private'],
  [[192, 168], 16, 'private'],
  // carrier-grade NAT, and the tailnets of Tailscale
  [[100, 64], 10, 'shared'],
  // link-local, with the cloud metadata services at 169.254.169.254
  [[169, 254], 16, 'link-local'],
  [[192, 0, 0], 24, 'reserved'],
  [[192, 0, 2], 24, 'reserved'],
  [[198, 18], 15, 'reserved'],
  [[198, 51, 100], 24, 'reserved'],
  [[203, 0, 113], 24, 'reserved'],
  [[224], 4, 'multicast'],
  [[240], 4, 'reserved'],
];

/**
 * The bytes of an IPv4 or IPv6 address literal.
 *
 * @param text - The address, IPv6 with or without brackets and a zone (`fe80::1%en0`).
 * @returns 4 or 16 bytes, or undefined when it is not an address literal (a name).
 */
export function parseAddress(text: string): Uint8Array | undefined {
  const s = text.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const v4 = parseV4(s);
  if (v4) return v4;
  if (!s.includes(':')) return undefined;
  let tail: number[] = [];
  let head = s;
  // an IPv4 address in the last 32 bits (::ffff:10.0.0.1)
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const four = parseV4(dotted[2]!);
    if (!four) return undefined;
    tail = [(four[0]! << 8) | four[1]!, (four[2]! << 8) | four[3]!];
    head = dotted[1]!.endsWith('::') ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = head.split('::');
  if (halves.length > 2) return undefined;
  const left = hexGroups(halves[0]);
  const right = [...hexGroups(halves[1]), ...tail];
  if (halves.length === 1 && tail.length) right.unshift(...left.splice(0));
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0) || (halves.length === 2 && fill < 1)) {
    return undefined;
  }
  const words = [...left, ...Array<number>(fill).fill(0), ...right];
  if (words.some((w) => Number.isNaN(w))) return undefined;
  const bytes = new Uint8Array(16);
  words.forEach((w, i) => {
    bytes[i * 2] = w >> 8;
    bytes[i * 2 + 1] = w & 0xff;
  });
  return bytes;
}

/**
 * The 16-bit groups of one side of an IPv6 address.
 *
 * @param part - Hex groups between colons; undefined or empty for none.
 * @returns The numbers, NaN for a group that is not hex.
 */
function hexGroups(part: string | undefined): number[] {
  if (!part) return [];
  return part.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
}

/**
 * The IPv4 address in an IPv4-mapped IPv6 address, else the address itself.
 *
 * @param x - The address, as bytes.
 * @returns 4 bytes for a mapped address, else `x`.
 */
function unmapped(x: Uint8Array): Uint8Array {
  return x.length === 16 && inRange(x, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)
    ? x.slice(12)
    : x;
}

/**
 * The bytes of a dotted-quad IPv4 address.
 *
 * @param s - The text.
 * @returns 4 bytes, or undefined.
 */
function parseV4(s: string): Uint8Array | undefined {
  const parts = s.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) {
    return undefined;
  }
  return Uint8Array.from(parts.map(Number));
}

/**
 * Whether `bytes` starts with the `bits` first bits of `prefix`.
 *
 * @param bytes - The address.
 * @param prefix - The range's first bytes.
 * @param bits - The prefix length.
 * @returns True inside the range.
 */
function inRange(bytes: Uint8Array, prefix: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if (((bytes[byte] ?? 0) & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
  }
  return true;
}

/**
 * The class of addresses that are not the internet `address` belongs to.
 *
 * @param address - An IPv4 or IPv6 address literal.
 * @param own - This host's own addresses: they are blocked whatever their class.
 * @returns The class, or undefined for an address on the internet. A text that is not an
 *   address is `reserved`.
 */
export function blockedClass(
  address: string,
  own: readonly string[] = [],
): BlockedClass | undefined {
  const bytes = parseAddress(address);
  if (!bytes) return 'reserved';
  if (own.some((o) => sameAddress(parseAddress(o), bytes))) return 'host';
  if (bytes.length === 4) {
    if (bytes.every((b) => b === 255)) return 'reserved';
    return V4_BLOCKED.find(([prefix, bits]) => inRange(bytes, prefix, bits))?.[2];
  }
  // IPv6 with an IPv4 address in it: mapped (::ffff:0:0/96), compatible (::/96), NAT64
  // (64:ff9b::/96) and 6to4 (2002::/16) reach that IPv4 address
  const embedded =
    inRange(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96) ||
    (inRange(bytes, [], 96) && !inRange(bytes, [], 120)) ||
    inRange(bytes, [0, 0x64, 0xff, 0x9b], 96)
      ? bytes.slice(12)
      : inRange(bytes, [0x20, 0x02], 16)
        ? bytes.slice(2, 6)
        : undefined;
  if (embedded) return blockedClass(Array.from(embedded).join('.'), own);
  if (inRange(bytes, [], 127)) return bytes[15] === 1 ? 'loopback' : 'unspecified';
  if (inRange(bytes, [0xfe, 0x80], 10)) return 'link-local';
  if (inRange(bytes, [0xfc], 7)) return 'private';
  // site-local, deprecated but still routed by some networks
  if (inRange(bytes, [0xfe, 0xc0], 10)) return 'private';
  if (inRange(bytes, [0xff], 8)) return 'multicast';
  if (inRange(bytes, [0x01, 0x00, 0, 0, 0, 0, 0, 0], 64)) return 'reserved';
  if (inRange(bytes, [0x20, 0x01, 0x0d, 0xb8], 32)) return 'reserved';
  return undefined;
}

/**
 * Whether two addresses are the same, an IPv4-mapped IPv6 address equal to its IPv4 one.
 *
 * @param a - One, as bytes.
 * @param b - The other.
 * @returns True when equal.
 */
function sameAddress(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const [x, y] = [unmapped(a), unmapped(b)];
  return x.length === y.length && x.every((byte, i) => byte === y[i]);
}

/**
 * The policy for unkernel's `policyBackend`: each guest connection and UDP flow is checked when
 * it is made, on the address it goes to. An address literal (what unkernel's network stack
 * passes for a guest connection) is checked as it is. A name (from a backend that dials names)
 * is resolved here, refused when any of its addresses is blocked, and dialled at the first one,
 * so that it cannot resolve to another address between the check and the connection.
 *
 * @param options - Whether to block (`private`), and who hears of refusals.
 * @param host - The host's resolver and addresses.
 * @returns The policy.
 */
export function netPolicy(
  options: NetPolicyOptions,
  host: NetPolicyHost,
): (flow: NetFlow) => Promise<NetVerdict> {
  return async (flow) => {
    if (options.private === false) return true;
    const own = host.ownAddresses();
    const literal = parseAddress(flow.host) !== undefined;
    const addresses = literal ? [flow.host] : await host.lookup(flow.host).catch(() => []);
    if (addresses.length === 0) return false;
    for (const address of addresses) {
      const reason = blockedClass(address, own);
      if (!reason) continue;
      options.onBlocked?.({
        transport: flow.transport,
        host: flow.host,
        port: flow.port,
        address,
        reason,
      });
      return false;
    }
    return literal ? true : { host: addresses[0]! };
  };
}
