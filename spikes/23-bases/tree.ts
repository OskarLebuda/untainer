// Whether an image built over a base is the whole image: mount the base and the image's own layer
// with overlayfs in the builder VM, as the runtime does, list every path (type, mode, owner,
// mtime, size, md5, link target, device, xattrs, hard links) and compare with the same image
// built without the base.
//   node spikes/23-bases/tree.ts <whole image dir> <image dir over a base>
import { writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Builder } from '../../packages/untainer/src/build/builder.ts';
import { unpackLayer } from '../../packages/untainer/src/build/pack.ts';
import { inspectImage } from '../../packages/untainer/test/support/inspect.ts';
import { readFileSync } from 'node:fs';

const [whole, over] = process.argv.slice(2) as [string, string];
/**
 * Write a layer of an image directory as an erofs file.
 *
 * @param dir - The image directory.
 * @param i - Which layer.
 * @returns The file's path.
 */
async function layerFile(dir: string, i: number): Promise<string> {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const path = join(tmpdir(), `untainer-tree-${process.pid}-${dir.replaceAll('/', '_')}-${i}.erofs`);
  writeFileSync(path, await unpackLayer(dir, manifest.layers[i]));
  return path;
}
const builder = await Builder.start({ cacheDir: join(homedir(), '.cache', 'untainer') });
try {
  const expected = await inspectImage(builder, await layerFile(whole, 0));
  const actual = await inspectImage(builder, await layerFile(over, 1), await layerFile(over, 0));
  let differences = 0;
  for (const [path, entry] of expected.tree) {
    if (JSON.stringify(actual.tree.get(path)) !== JSON.stringify(entry)) {
      if (differences++ < 5) console.log(`differs: ${path}`, entry, actual.tree.get(path));
    }
  }
  for (const path of actual.tree.keys()) if (!expected.tree.has(path)) differences++;
  const links = JSON.stringify(actual.hardlinkGroups) === JSON.stringify(expected.hardlinkGroups);
  console.log(
    `${expected.tree.size} and ${actual.tree.size} paths, ${differences} differences, hard links ${links ? 'the same' : 'differ'}`,
  );
} finally {
  await builder.close();
}
