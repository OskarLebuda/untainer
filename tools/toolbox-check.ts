// Check that every pinned toolbox package can still be fetched from Alpine's CDN and matches its
// pin, ignoring the cache and the mirrors. Alpine keeps only the newest build of a package, so
// this fails once an update replaces one of them: time to move the pins or rely on the mirror.
//
//   node tools/toolbox-check.ts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageBytes, TOOLBOX_PACKAGES } from '../packages/untainer/src/build/toolbox.ts';

const cacheDir = mkdtempSync(join(tmpdir(), 'untainer-toolbox-check-'));
let failed = 0;
try {
  for (const pkg of TOOLBOX_PACKAGES) {
    const file = `${pkg.name}-${pkg.version}.apk`;
    try {
      await packageBytes(pkg, { cacheDir });
      console.log(`ok      ${file}`);
    } catch (error) {
      failed++;
      console.log(`missing ${file}: ${(error as Error).message}`);
    }
  }
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
