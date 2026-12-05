import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';
import { listPackages } from '../src/build/packages.ts';
import { writeTar } from '../src/build/tar.ts';
import type { TarEntryInput } from '../src/types/tar.ts';

/**
 * A file entry for a layer tar.
 *
 * @param name - Its path.
 * @param text - Its content.
 * @returns The entry.
 */
function file(name: string, text = ''): TarEntryInput {
  return { name, data: new TextEncoder().encode(text) };
}

test('packages and licenses from apk, dpkg and global npm packages, layer over layer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'untainer-packages-'));
  try {
    const lower = join(dir, 'lower.tar');
    const upper = join(dir, 'upper.tar');
    writeFileSync(
      lower,
      writeTar([
        file(
          './lib/apk/db/installed',
          'C:x\nP:musl\nV:1.2.5-r10\nL:MIT\n\nP:busybox\nV:1.37.0-r30\nL:GPL-2.0-only\no:busybox\n',
        ),
        file(
          'var/lib/dpkg/status',
          'Package: libc6\nStatus: install ok installed\nVersion: 2.36-9\n\n' +
            'Package: gone\nStatus: deinstall ok config-files\nVersion: 1\n',
        ),
        file(
          'usr/share/doc/libc6/copyright',
          'Files: *\nLicense: LGPL-2.1+\n\nFiles: debian/*\nLicense: GPL-2+\n\nLicense: LGPL-2.1+\n text\n',
        ),
        file(
          'usr/local/lib/node_modules/npm/package.json',
          '{"name":"npm","version":"11.0.0","license":"Artistic-2.0"}',
        ),
        file(
          'usr/local/lib/node_modules/@scope/tool/package.json',
          '{"name":"@scope/tool","version":"1.0.0","license":{"type":"MIT"}}',
        ),
        file(
          'usr/local/lib/node_modules/npm/node_modules/dep/package.json',
          '{"name":"dep","version":"1.0.0"}',
        ),
      ]),
    );
    // the upper layer removes the npm package and replaces the apk database
    writeFileSync(
      upper,
      writeTar([
        file('usr/local/lib/node_modules/.wh.npm'),
        file('lib/apk/db/installed', 'P:musl\nV:1.2.5-r11\nL:MIT\n'),
      ]),
    );
    expect(await listPackages([lower, upper])).toEqual({
      schema: 1,
      packages: [
        { manager: 'apk', name: 'musl', version: '1.2.5-r11', license: 'MIT' },
        { manager: 'dpkg', name: 'libc6', version: '2.36-9', license: 'LGPL-2.1+ AND GPL-2+' },
        { manager: 'npm', name: '@scope/tool', version: '1.0.0', license: 'MIT' },
      ],
      config: [],
      licenses: { MIT: 2, 'LGPL-2.1+ AND GPL-2+': 1 },
    });
    // without the upper layer, both apk packages and npm are there
    const lowerOnly = await listPackages([lower]);
    expect(lowerOnly.packages.map((p) => `${p.manager}:${p.name}`)).toEqual([
      'apk:busybox',
      'apk:musl',
      'dpkg:libc6',
      'npm:@scope/tool',
      'npm:npm',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('what the image config says of software no package manager installed, as written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'untainer-packages-'));
  try {
    const layer = join(dir, 'layer.tar');
    writeFileSync(layer, writeTar([file('lib/apk/db/installed', 'P:musl\nV:1.2.5-r10\nL:MIT\n')]));
    const list = await listPackages([layer], {
      Env: [
        'PATH=/usr/local/bin:/usr/bin',
        'NODE_VERSION=24.11.1',
        'YARN_VERSION=1.22.22',
        'PG_MAJOR=17',
        'PG_VERSION=17.7',
        'PG_SHA256=abc',
        'VERSION=1',
      ],
      Labels: {
        'org.opencontainers.image.version': '17.7',
        'org.opencontainers.image.licenses': 'PostgreSQL',
        maintainer: 'someone',
      },
    });
    expect(list.config).toEqual([
      { source: 'env', key: 'NODE_VERSION', value: '24.11.1' },
      { source: 'env', key: 'PG_VERSION', value: '17.7' },
      { source: 'env', key: 'YARN_VERSION', value: '1.22.22' },
      { source: 'label', key: 'org.opencontainers.image.licenses', value: 'PostgreSQL' },
      { source: 'label', key: 'org.opencontainers.image.version', value: '17.7' },
    ]);
    // they are not packages, and count for no license
    expect(list.packages).toHaveLength(1);
    expect(list.licenses).toEqual({ MIT: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
