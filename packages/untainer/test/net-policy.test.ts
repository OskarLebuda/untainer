// The address checks behind policyBackend(): every class of addresses, and names.
import { expect, test } from 'vite-plus/test';
import { blockedClass, netPolicy, parseAddress } from '../src/runtime/net-policy.ts';
import type { BlockedConnection } from '../src/types/net.ts';

test('every class of addresses that is not the internet is blocked, IPv4 and IPv6', () => {
  const cases: Array<[string, string | undefined]> = [
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback'],
    ['10.0.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.254', 'private'],
    ['192.168.1.10', 'private'],
    ['100.64.0.1', 'shared'],
    ['100.127.255.255', 'shared'],
    ['169.254.169.254', 'link-local'],
    ['169.254.1.1', 'link-local'],
    ['224.0.0.251', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['255.255.255.255', 'reserved'],
    ['240.0.0.1', 'reserved'],
    ['192.0.2.1', 'reserved'],
    ['198.18.0.1', 'reserved'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['fe80::1', 'link-local'],
    ['fe80::1%en0', 'link-local'],
    ['fd00::1', 'private'],
    ['fc00::abcd', 'private'],
    ['fec0::1', 'private'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'reserved'],
    // IPv6 that reaches an IPv4 address
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:169.254.169.254', 'link-local'],
    ['::ffff:10.1.2.3', 'private'],
    ['64:ff9b::192.168.0.1', 'private'],
    ['::10.0.0.1', 'private'],
    ['2002:c0a8:0101::1', 'private'],
    // the internet
    ['1.1.1.1', undefined],
    ['8.8.8.8', undefined],
    ['172.32.0.1', undefined],
    ['100.128.0.1', undefined],
    ['169.255.0.1', undefined],
    ['2606:4700:4700::1111', undefined],
    ['::ffff:1.1.1.1', undefined],
    ['2002:0808:0808::1', undefined],
  ];
  for (const [address, expected] of cases) {
    expect([address, blockedClass(address)]).toEqual([address, expected]);
  }
});

test("the host's own addresses are blocked whatever their class, also IPv4-mapped", () => {
  const own = ['203.0.114.7', '2a01:4f8::7'];
  expect(blockedClass('203.0.114.7', own)).toBe('host');
  expect(blockedClass('::ffff:203.0.114.7', own)).toBe('host');
  expect(blockedClass('2a01:4f8:0:0::7', own)).toBe('host');
  expect(blockedClass('203.0.114.8', own)).toBeUndefined();
});

test('address literals parse, names and malformed text do not', () => {
  expect(parseAddress('1.2.3.4')).toEqual(Uint8Array.from([1, 2, 3, 4]));
  expect(parseAddress('::ffff:1.2.3.4')?.length).toBe(16);
  expect(parseAddress('1:2:3:4:5:6:7:8')?.[15]).toBe(8);
  for (const text of [
    'example.com',
    'localhost',
    '1.2.3',
    '256.0.0.1',
    '1::2::3',
    '1:2:3:4:5:6:7:8:9',
    ':::',
  ]) {
    expect([text, parseAddress(text)]).toEqual([text, undefined]);
  }
  expect(blockedClass('not-an-address')).toBe('reserved');
});

/**
 * A policy over a fake resolver and fake interfaces.
 *
 * @param names - What each name resolves to.
 * @param options - The policy's options.
 * @returns The policy, and the refusals it reported.
 */
function policyWith(names: Record<string, string[]>, options: { private?: boolean } = {}) {
  const blocked: BlockedConnection[] = [];
  const lookups: string[] = [];
  const policy = netPolicy(
    { ...options, onBlocked: (b) => blocked.push(b) },
    {
      lookup: async (name) => {
        lookups.push(name);
        if (!names[name]) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
        return names[name];
      },
      ownAddresses: () => ['127.0.0.1', '203.0.114.7'],
    },
  );
  return { policy, blocked, lookups };
}

test('a connection is checked on its address, and an internet address passes', async () => {
  const { policy, blocked } = policyWith({});
  expect(await policy({ transport: 'tcp', host: '1.1.1.1', port: 443 })).toBe(true);
  expect(await policy({ transport: 'tcp', host: '169.254.169.254', port: 80 })).toBe(false);
  expect(await policy({ transport: 'udp', host: '192.168.1.1', port: 53 })).toBe(false);
  expect(await policy({ transport: 'tcp', host: '203.0.114.7', port: 22 })).toBe(false);
  expect(blocked.map((b) => [b.transport, b.address, b.reason])).toEqual([
    ['tcp', '169.254.169.254', 'link-local'],
    ['udp', '192.168.1.1', 'private'],
    ['tcp', '203.0.114.7', 'host'],
  ]);
});

test('a name that resolves to a local address is refused; another is dialled where it was checked', async () => {
  const { policy, blocked } = policyWith({
    'rebind.test': ['127.0.0.1'],
    'mixed.test': ['93.184.215.14', '10.0.0.5'],
    'metadata.test': ['169.254.169.254'],
    'v6.test': ['::1'],
    'example.test': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
  });
  expect(await policy({ transport: 'tcp', host: 'rebind.test', port: 80 })).toBe(false);
  expect(await policy({ transport: 'tcp', host: 'mixed.test', port: 80 })).toBe(false);
  expect(await policy({ transport: 'tcp', host: 'metadata.test', port: 80 })).toBe(false);
  expect(await policy({ transport: 'tcp', host: 'v6.test', port: 80 })).toBe(false);
  expect(await policy({ transport: 'tcp', host: 'missing.test', port: 80 })).toBe(false);
  // pinned to the address that was checked, so the backend does not resolve the name again
  expect(await policy({ transport: 'tcp', host: 'example.test', port: 80 })).toEqual({
    host: '93.184.215.14',
  });
  expect(blocked.map((b) => [b.host, b.address, b.reason])).toEqual([
    ['rebind.test', '127.0.0.1', 'host'],
    ['mixed.test', '10.0.0.5', 'private'],
    ['metadata.test', '169.254.169.254', 'link-local'],
    ['v6.test', '::1', 'loopback'],
  ]);
});

test('private: false lets everything through, without resolving anything', async () => {
  const { policy, blocked, lookups } = policyWith(
    { 'rebind.test': ['127.0.0.1'] },
    { private: false },
  );
  expect(await policy({ transport: 'tcp', host: '127.0.0.1', port: 80 })).toBe(true);
  expect(await policy({ transport: 'tcp', host: 'rebind.test', port: 80 })).toBe(true);
  expect(blocked).toEqual([]);
  expect(lookups).toEqual([]);
});
