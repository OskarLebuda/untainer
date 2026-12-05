// The site's reference pages are written from the code (site/scripts/reference.ts): they must say
// what the code says now.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from 'vite-plus/test';

test('the CLI and SDK reference pages match the code', () => {
  const script = join(import.meta.dirname, '../../../site/scripts/reference.ts');
  const r = spawnSync(process.execPath, [script, '--check'], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
});
