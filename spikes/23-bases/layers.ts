// The layers of OCI images (linux/arm64), by the first 12 hex digits of their diff_ids: which
// images start with which base.
//   node spikes/23-bases/layers.ts alpine:3.24 node:24-alpine postgres:17-alpine
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReference } from '../../packages/untainer/src/build/reference.ts';
import { RegistryClient } from '../../packages/untainer/src/build/registry.ts';

const registry = new RegistryClient({ cacheDir: mkdtempSync(join(tmpdir(), 'untainer-layers-')) });
for (const ref of process.argv.slice(2)) {
  const image = await registry.resolve(parseReference(ref));
  console.log(`${ref}: ${image.config.rootfs.diff_ids.map((d) => d.slice(7, 19)).join(' ')}`);
}
