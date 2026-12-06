import { defineConfig } from 'bumpp';

// `pnpm release`: bumps the version, commits `chore: release vX.Y.Z`, tags it and pushes; the tag
// starts .github/workflows/release.yml, which publishes to npm (trusted publishing) and writes the
// GitHub release. Then `sh tools/release.sh` writes the CHANGELOG from the commits.
export default defineConfig({
  files: ['package.json'],
  commit: 'chore: release v%s',
  tag: 'v%s',
  push: true,
  all: true,
});
