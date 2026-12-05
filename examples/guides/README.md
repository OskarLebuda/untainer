# The guides' code

Every named code block of the site's guides (`site/1.guide`, `site/3.guides`) and of the README
is a file here, byte for byte: `packages/untainer/test/guides.test.ts` fails when they differ,
and `packages/untainer/test/guides.e2e.test.ts` runs them (`pnpm test:e2e`).
