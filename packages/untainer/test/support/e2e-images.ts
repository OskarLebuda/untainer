// The Docker Hub images of the end-to-end tests. `tools/e2e-cache-key.ts` resolves the same list
// for the CI cache key, so the two cannot drift apart.
export const E2E_IMAGES = { node: 'node:24-alpine', postgres: 'postgres:17-alpine' } as const;
