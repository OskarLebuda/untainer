import { expect, test } from 'vite-plus/test';
import { manifestJson } from '../src/build/build.ts';
import { parseManifest } from '../src/core/manifest.ts';

test('manifest.json keeps lists of chunk indexes on one line and reads back the same', () => {
  const removed = Array.from({ length: 950 }, (_, i) => 144 + i);
  const manifest = parseManifest({
    schema: 1,
    name: 'postgres',
    arch: 'aarch64',
    layers: [{ digest: `sha256:${'a'.repeat(64)}`, role: 'app', size: 286773248, removed }],
    config: { cmd: ['postgres'] },
    annotations: {},
  });
  const text = manifestJson(manifest);
  expect(parseManifest(JSON.parse(text))).toEqual(manifest);
  expect(text).toContain(`"removed": [${removed.join(',')}]`);
  expect(text.length).toBeLessThan(JSON.stringify(manifest, null, 2).length / 2);
  expect(text.endsWith('}\n')).toBe(true);
});
