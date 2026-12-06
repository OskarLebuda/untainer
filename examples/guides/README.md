# The guides' code

Every named code block of the site's guides (`docs/1.guide`, `docs/3.guides`) and of the README
is a file here, byte for byte: `test/guides.test.ts` fails when they differ,
and `test/guides.e2e.test.ts` runs them (`pnpm test:e2e`).
