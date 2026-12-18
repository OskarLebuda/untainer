import { defineConfig } from 'bumpp';

// What bumpp does in `pnpm release` (tools/release.sh, which checks first that a release can go):
// bumps the version, gives the `## Unreleased` section of CHANGELOG.md that version and today's
// date, commits both as `chore: release vX.Y.Z`, tags the commit and pushes. The tag starts
// .github/workflows/release.yml: npm (trusted publishing), the GitHub release with the section's
// text, and the site.
export default defineConfig({
  files: ['package.json'],
  commit: 'chore: release v%s',
  tag: 'v%s',
  push: true,
  all: true,
  execute: 'node tools/changelog.ts stamp',
});
