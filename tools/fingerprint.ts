// Build the test images and print a fingerprint of every file of their image directories, as
// JSON. CI runs it on Linux and macOS and compares: a build is deterministic only if both agree.
//
//   node tools/fingerprint.ts > fingerprint.json
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Builder } from '../packages/untainer/src/build/builder.ts';
import { buildFromLayers, defaultCacheDir } from '../packages/untainer/src/build/build.ts';
import { writeTar } from '../packages/untainer/src/build/tar.ts';
import { helloImage } from '../packages/untainer/test/support/images.ts';
import { syntheticLayers } from '../packages/untainer/test/support/synthetic.ts';

/**
 * Hash every file below `dir`.
 *
 * @param dir - An image directory.
 * @returns Relative paths, sorted, to the SHA-256 of their content.
 */
function fingerprint(dir: string): Record<string, string> {
  const files = (readdirSync(dir, { recursive: true }) as string[])
    .map((f) => join(dir, f))
    .filter((f) => {
      try {
        readFileSync(f);
        return true;
      } catch {
        return false;
      }
    })
    .sort();
  return Object.fromEntries(
    files.map((f) => [
      relative(dir, f),
      createHash('sha256').update(readFileSync(f)).digest('hex'),
    ]),
  );
}

const cacheDir = defaultCacheDir();
const work = mkdtempSync(join(tmpdir(), 'untainer-fingerprint-'));
const tars = syntheticLayers().map((layer, i) => {
  const path = join(work, `layer-${i}.tar`);
  writeFileSync(path, writeTar(layer));
  return path;
});
const builder = await Builder.start({ cacheDir });
try {
  await buildFromLayers(
    {
      tars,
      config: { Cmd: ['/bin/sh'] },
      name: 'synthetic',
      source: { type: 'test', ref: 'synthetic' },
    },
    { outDir: join(work, 'synthetic'), cacheDir, builder },
  );
} finally {
  await builder.close();
}
const hello = await helloImage();
const helloDir = readdirSync(join(cacheDir, 'test-images'))
  .filter((d) => d.startsWith('hello-') && !d.includes('.'))
  .map((d) => join(cacheDir, 'test-images', d))
  .find((d) =>
    readFileSync(join(d, 'manifest.json'), 'utf8').includes(hello.manifest.layers[0]!.digest),
  );
console.log(
  JSON.stringify(
    { synthetic: fingerprint(join(work, 'synthetic')), hello: fingerprint(helloDir!) },
    null,
    2,
  ),
);
