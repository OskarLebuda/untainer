import { describe, expect, test } from 'vite-plus/test';
import { readTar, writeTar } from '../src/build/tar.ts';
import type { TarEntry } from '../src/types/tar.ts';
import { flattenLayers } from './support/oci-tree.ts';
import { syntheticLayers } from './support/synthetic.ts';

/**
 * Write the synthetic layers as tars and read them back, as a build would get them.
 *
 * @returns The entries of each layer.
 */
async function syntheticEntries(): Promise<TarEntry[][]> {
  const layers: TarEntry[][] = [];
  for (const input of syntheticLayers()) {
    const entries: TarEntry[] = [];
    for await (const e of readTar(
      (async function* () {
        yield writeTar(input);
      })(),
    ))
      entries.push(e);
    layers.push(entries);
  }
  return layers;
}

/**
 * A tar entry with neutral metadata.
 *
 * @param name - Its name in the archive.
 * @param type - Its type; a regular file by default.
 * @returns The entry.
 */
function entry(name: string, type: TarEntry['type'] = 'file'): TarEntry {
  return {
    name,
    type,
    mode: 0o644,
    uid: 0,
    gid: 0,
    mtime: 0,
    linkname: '',
    devmajor: 0,
    devminor: 0,
    xattrs: {},
    size: 0,
    offset: 0,
    data: new Uint8Array(0),
  };
}

describe('flattenLayers', () => {
  test('applies whiteouts, opaque directories, replacements and hard links', async () => {
    const { tree, hardlinkGroups } = flattenLayers(await syntheticEntries());
    expect(tree.has('/etc/old')).toBe(false);
    expect([...tree.keys()].filter((p) => p.startsWith('/var/cache/'))).toEqual(['/var/cache/z']);
    expect(tree.get('/etc/conf')).toMatchObject({ size: 12, xattrs: { 'user.note': '7632' } });
    expect(tree.get('/etc')?.mtime).toBe(1_600_000_200);
    expect(tree.get('/')).toMatchObject({ type: 'dir', mode: 0o750 });
    expect(tree.get('/dev/sda')).toMatchObject({ type: 'block', dev: '8:0', gid: 6 });
    expect(tree.get('/bin/su')?.mode).toBe(0o4755);
    expect(hardlinkGroups).toEqual([
      ['/usr/bin/a', '/usr/bin/b', '/usr/bin/c'],
      ['/usr/bin/p', '/usr/bin/q'],
    ]);
  });

  test('a whiteout removes a whole directory', () => {
    const { tree } = flattenLayers([
      [entry('d', 'dir'), entry('d/a'), entry('d/sub', 'dir'), entry('d/sub/b')],
      [entry('.wh.d')],
    ]);
    expect([...tree.keys()]).toEqual([]);
  });
});
