import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vite-plus/test';
import { readTar, writeTar } from '../src/build/tar.ts';
import type { TarEntry } from '../src/types/tar.ts';

/**
 * Read a whole archive from memory, delivered in small pieces to exercise the stream handling.
 *
 * @param bytes - The archive.
 * @returns Its entries.
 */
async function readAll(bytes: Uint8Array): Promise<TarEntry[]> {
  /**
   * Yield the archive 777 bytes at a time.
   *
   * @returns An async iterator over the pieces.
   * @yields Each piece.
   */
  async function* pieces(): AsyncGenerator<Uint8Array> {
    for (let at = 0; at < bytes.length; at += 777) yield bytes.subarray(at, at + 777);
  }
  const out: TarEntry[] = [];
  for await (const entry of readTar(pieces())) out.push(entry);
  return out;
}

const capability = new Uint8Array([1, 0, 0, 2, 0, 0x20, 0, 0, ...Array(12).fill(0), 0xff, 0x80]);

describe('tar', () => {
  test('round-trips every entry type with its metadata', async () => {
    const longName = `deep/${'d'.repeat(120)}/file`;
    const bytes = writeTar([
      { name: './', type: 'dir', mode: 0o750, mtime: 1_600_000_000 },
      {
        name: 'bin/ping',
        mode: 0o4755,
        data: new Uint8Array([1, 2, 3]),
        xattrs: { 'security.capability': capability },
      },
      { name: 'bin/pong', type: 'hardlink', linkname: 'bin/ping' },
      { name: 'lib/link', type: 'symlink', mode: 0o777, linkname: '../bin/ping' },
      { name: 'dev/null', type: 'char', mode: 0o666, devmajor: 1, devminor: 3 },
      { name: 'dev/sda', type: 'block', devmajor: 8, devminor: 0, gid: 6 },
      { name: 'run/pipe', type: 'fifo', mode: 0o620 },
      {
        name: longName,
        uid: 70_000,
        gid: 70_001,
        mtime: 1_700_000_000,
        data: new Uint8Array(1000).fill(7),
      },
    ]);
    const entries = await readAll(bytes);
    expect(entries.map((e) => [e.name, e.type, e.mode.toString(8)])).toEqual([
      ['./', 'dir', '750'],
      ['bin/ping', 'file', '4755'],
      ['bin/pong', 'hardlink', '644'],
      ['lib/link', 'symlink', '777'],
      ['dev/null', 'char', '666'],
      ['dev/sda', 'block', '644'],
      ['run/pipe', 'fifo', '620'],
      [longName, 'file', '644'],
    ]);
    expect(entries[1]!.xattrs['security.capability']).toEqual(capability);
    expect(entries[1]!.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(entries[2]!.linkname).toBe('bin/ping');
    expect(entries[3]!.linkname).toBe('../bin/ping');
    expect([entries[4]!.devmajor, entries[4]!.devminor, entries[5]!.gid]).toEqual([1, 3, 6]);
    expect([entries[7]!.uid, entries[7]!.gid, entries[7]!.mtime, entries[7]!.data.length]).toEqual([
      70_000, 70_001, 1_700_000_000, 1000,
    ]);
    // every file's content is where its entry says, also after PAX headers and a long name
    for (const e of entries.filter((x) => x.type === 'file')) {
      expect([e.name, e.size]).toEqual([e.name, e.data.length]);
      expect(bytes.subarray(e.offset, e.offset + e.size)).toEqual(e.data);
    }
  });

  test('rejects a corrupted header', async () => {
    const bytes = writeTar([{ name: 'a', data: new Uint8Array([1]) }]);
    bytes[0] = 'b'.charCodeAt(0);
    await expect(readAll(bytes)).rejects.toThrow('checksum');
  });

  test('rejects an archive cut inside an entry', async () => {
    const bytes = writeTar([{ name: 'a', data: new Uint8Array(4000) }]);
    await expect(readAll(bytes.subarray(0, 2048))).rejects.toThrow('ends inside');
  });

  test("the system tar reads what writeTar wrote, and readTar reads the system tar's archives", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'untainer-tar-'));
    writeFileSync(
      join(dir, 'ours.tar'),
      writeTar([
        { name: 'hello.txt', data: new TextEncoder().encode('hi\n'), mtime: 1_700_000_000 },
      ]),
    );
    const listing = execFileSync('tar', ['-tvf', join(dir, 'ours.tar')]).toString();
    expect(listing).toContain('hello.txt');
    expect(execFileSync('tar', ['-xOf', join(dir, 'ours.tar'), 'hello.txt']).toString()).toBe(
      'hi\n',
    );

    const tree = join(dir, 'tree');
    mkdirSync(join(tree, 'x'.repeat(110)), { recursive: true });
    writeFileSync(join(tree, 'x'.repeat(110), 'file'), 'content');
    symlinkSync('file', join(tree, 'x'.repeat(110), 'link'));
    execFileSync('tar', ['-cf', join(dir, 'theirs.tar'), '-C', tree, '.']);
    const entries = await readAll(new Uint8Array(readFileSync(join(dir, 'theirs.tar'))));
    const file = entries.find((e) => e.name.endsWith(`${'x'.repeat(110)}/file`));
    expect(new TextDecoder().decode(file?.data)).toBe('content');
    expect(entries.find((e) => e.name.endsWith('/link'))?.linkname).toBe('file');
  });
});
