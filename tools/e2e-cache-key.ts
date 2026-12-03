// Print what the end-to-end tests' cache holds: the digest each test image resolves to now, and
// the toolbox pins. CI hashes the output into the cache key, so the cache is saved once and
// replaced only when a tag moves or a pin changes.
//
//   node tools/e2e-cache-key.ts
import { parseReference } from '../packages/untainer/src/build/reference.ts';
import { RegistryClient } from '../packages/untainer/src/build/registry.ts';
import { TOOLBOX_PACKAGES } from '../packages/untainer/src/build/toolbox.ts';
import { E2E_IMAGES } from '../packages/untainer/test/support/e2e-images.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const registry = new RegistryClient({ cacheDir: mkdtempSync(join(tmpdir(), 'untainer-key-')) });
for (const ref of Object.values(E2E_IMAGES)) {
  const image = await registry.resolve(parseReference(ref));
  console.log(`${ref} ${image.digest}`);
}
for (const pkg of TOOLBOX_PACKAGES) console.log(`${pkg.name}-${pkg.version} ${pkg.sha256}`);
