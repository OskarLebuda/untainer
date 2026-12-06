// The Docker Hub images of the end-to-end tests. `tools/e2e-cache-key.ts` resolves the same list
// for the CI cache key, so the two cannot drift apart.
export const E2E_IMAGES = { node: 'node:24-alpine', postgres: 'postgres:17-alpine' } as const;

/**
 * The hello test image as published in the repository of test images
 * (`tools/publish-test-image.ts`), pinned by its tag. `UNTAINER_GH_IMAGE` overrides it.
 */
export const PUBLISHED_HELLO = 'gh:OskarLebuda/untainer-images/hello#hello-78fc67baa844';
