import type { TarEntryInput } from '../../src/types/tar.ts';

const CAP_NET_RAW = 13;
const CAP_NET_BIND_SERVICE = 10;

/**
 * A `security.capability` value (struct vfs_cap_data, revision 2) granting `capability` as
 * permitted and effective: the `cap_xxx+ep` of setcap.
 *
 * @param capability - The capability number, such as 10 for CAP_NET_BIND_SERVICE.
 * @returns The 20-byte xattr value.
 */
export function capabilityXattr(capability: number): Uint8Array {
  const value = new Uint8Array(20);
  const view = new DataView(value.buffer);
  view.setUint32(0, 0x02000001, true); // revision 2, effective
  view.setUint32(4, 2 ** capability, true); // permitted, low word
  return value;
}

/**
 * Encode text as UTF-8.
 *
 * @param text - Any text.
 * @returns Its bytes.
 */
function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Two layers that hold every case a build must keep: a file capability and a user xattr, a file
 * replaced with a new xattr, two hard-link groups, character and block devices, a FIFO, a setuid
 * file, distinct mtimes, a whiteout, an opaque directory, and an entry for `./` (mode 0750) in the
 * first layer only.
 *
 * @returns The entries of each layer, bottom layer first.
 */
export function syntheticLayers(): TarEntryInput[][] {
  const dirs = ['bin', 'etc', 'usr', 'usr/bin', 'var', 'var/cache', 'dev', 'run', 'lib'];
  const layer1: TarEntryInput[] = [
    { name: './', type: 'dir', mode: 0o750, mtime: 1_600_000_000 },
    ...dirs.map((name) => ({ name, type: 'dir' as const, mode: 0o755, mtime: 1_600_000_100 })),
    {
      name: 'bin/ping',
      mode: 0o755,
      mtime: 1_700_000_000,
      data: bytes('\x7fELF fake ping\n'),
      xattrs: { 'security.capability': capabilityXattr(CAP_NET_RAW) },
    },
    {
      name: 'bin/bind',
      mode: 0o755,
      mtime: 1_700_000_000,
      data: bytes('bind'),
      xattrs: { 'security.capability': capabilityXattr(CAP_NET_BIND_SERVICE) },
    },
    { name: 'bin/su', mode: 0o4755, mtime: 1_700_000_000, data: bytes('setuid') },
    {
      name: 'etc/conf',
      mtime: 1_700_000_000,
      data: bytes('one\n'),
      xattrs: { 'user.note': bytes('v1') },
    },
    { name: 'etc/old', mtime: 1_700_000_000, data: bytes('to be deleted\n') },
    {
      name: 'etc/secret',
      mode: 0o600,
      uid: 1000,
      gid: 1000,
      mtime: 1_650_000_000,
      data: bytes('s\n'),
    },
    {
      name: 'usr/bin/a',
      mode: 0o755,
      mtime: 1_700_000_000,
      data: new Uint8Array(100_000).fill(120),
    },
    { name: 'usr/bin/b', type: 'hardlink', linkname: 'usr/bin/a' },
    { name: 'usr/bin/c', type: 'hardlink', linkname: 'usr/bin/a' },
    {
      name: 'usr/bin/p',
      mode: 0o755,
      mtime: 1_700_000_000,
      data: new Uint8Array(50_000).fill(121),
    },
    { name: 'usr/bin/q', type: 'hardlink', linkname: 'usr/bin/p' },
    {
      name: 'lib/link',
      type: 'symlink',
      mode: 0o777,
      mtime: 1_700_000_000,
      linkname: '../usr/bin/a',
    },
    { name: 'dev/null', type: 'char', mode: 0o666, mtime: 1_700_000_000, devmajor: 1, devminor: 3 },
    {
      name: 'dev/sda',
      type: 'block',
      mode: 0o660,
      gid: 6,
      mtime: 1_700_000_000,
      devmajor: 8,
      devminor: 0,
    },
    { name: 'run/pipe', type: 'fifo', mode: 0o620, mtime: 1_700_000_000 },
    { name: 'var/cache/x', mtime: 1_700_000_000, data: bytes('x\n') },
    { name: 'var/cache/y', mtime: 1_700_000_000, data: bytes('y\n') },
  ];
  const layer2: TarEntryInput[] = [
    { name: 'etc', type: 'dir', mode: 0o755, mtime: 1_600_000_200 },
    { name: 'etc/.wh.old' },
    {
      name: 'etc/conf',
      mtime: 1_700_000_100,
      data: bytes('two, longer\n'),
      xattrs: { 'user.note': bytes('v2') },
    },
    { name: 'var', type: 'dir', mode: 0o755, mtime: 1_600_000_100 },
    { name: 'var/cache', type: 'dir', mode: 0o755, mtime: 1_600_000_300 },
    { name: 'var/cache/.wh..wh..opq' },
    { name: 'var/cache/z', mtime: 1_700_000_100, data: bytes('z\n') },
  ];
  return [layer1, layer2];
}
