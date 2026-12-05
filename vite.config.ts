import { defineConfig } from 'vite-plus';
import untainer from './packages/untainer/package.json' with { type: 'json' };

const { dependencies, peerDependencies } = untainer as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const packageDependencies = Object.keys({ ...dependencies, ...peerDependencies });

// One config for the whole repository. Run every vp command from the root:
// `vp pack` resolves its entries relative to the current directory.
const vm = process.env.UNTAINER_VM === '1' || process.env.UNTAINER_VM === 'memory';
// the tests that run a guest out of memory run on their own, one file at a time, after the rest:
// alongside other VMs (under amd64 emulation especially) their timing is not their own
const memory = process.env.UNTAINER_VM === 'memory';
const e2e = process.env.UNTAINER_E2E === '1';
const browser = process.env.UNTAINER_BROWSER === '1';

export default defineConfig({
  staged: {
    '*': 'vp check --fix',
  },
  fmt: {
    singleQuote: true,
    semi: true,
    // the demo's recording is written by site/scripts/record-trace.ts
    ignorePatterns: ['spikes/**', '**/*.md', 'site/public/demo/**'],
  },
  lint: {
    // site/.docs is the site's own project (its dependencies are in site/node_modules)
    // examples/guides/vitest imports vitest, as a project of its own would: the tests run it
    ignorePatterns: [
      'dist/**',
      'spikes/**',
      'site/.docs/**',
      'site/node_modules/**',
      'examples/guides/vitest/**',
    ],
    options: { typeAware: true, typeCheck: true },
    plugins: ['typescript', 'unicorn', 'oxc', 'jsdoc'],
    jsPlugins: [{ name: 'untainer', specifier: './tools/oxlint-plugin.js' }],
    rules: {
      'jsdoc/require-param': 'error',
      'jsdoc/require-param-description': 'error',
      'jsdoc/require-returns': ['error', { forceRequireReturn: true, forceReturnsWithAsync: true }],
      'jsdoc/require-returns-description': 'error',
      'jsdoc/check-tag-names': 'error',
      'untainer/require-jsdoc': 'error',
    },
    // Browser-safe code must not reach for Node: only the Node entry may import node: modules.
    overrides: [
      {
        files: ['packages/untainer/src/**/*.ts'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              patterns: [
                {
                  regex: '^node:',
                  message: 'Node-only: put it behind the Node entry (src/node.ts).',
                },
              ],
            },
          ],
        },
      },
      {
        // the Node entry and the build (Node-only by design) may use Node's modules
        files: [
          'packages/untainer/src/node.ts',
          'packages/untainer/src/build/**/*.ts',
          'packages/untainer/src/cli/**/*.ts',
        ],
        rules: { 'no-restricted-imports': 'off' },
      },
    ],
  },
  test: {
    // Unit tests run everywhere and fast. VM tests boot unkernel: `pnpm test:vm`. End-to-end tests
    // pull real images from Docker Hub: `pnpm test:e2e`.
    include: e2e
      ? ['packages/*/test/**/*.e2e.test.ts', 'examples/guides/vitest/*.test.ts']
      : memory
        ? ['packages/*/test/**/memory.vm.test.ts']
        : vm
          ? ['packages/*/test/**/*.vm.test.ts']
          : browser
            ? ['packages/*/test/**/*.browser.test.ts']
            : ['packages/*/test/**/*.test.ts'],
    exclude:
      vm && !memory
        ? ['**/memory.vm.test.ts', '**/node_modules/**']
        : e2e || vm || browser
          ? ['**/node_modules/**']
          : ['**/*.vm.test.ts', '**/*.e2e.test.ts', '**/*.browser.test.ts', '**/node_modules/**'],
    ...(memory ? { fileParallelism: false } : {}),
    testTimeout: e2e ? 900_000 : vm || browser ? 300_000 : 5_000,
    // the first VM run builds the test image (its packages are downloaded once)
    hookTimeout: e2e || vm || browser ? 600_000 : 10_000,
    // the examples import the package by name; tests run them against the sources, unbuilt
    // the guides' code imports the package as a user's would; vitest is vite-plus's
    alias: [
      {
        find: /^untainer\/kit$/,
        replacement: new URL('packages/untainer/src/kit.ts', import.meta.url).pathname,
      },
      {
        find: /^untainer$/,
        replacement: new URL('packages/untainer/src/node.ts', import.meta.url).pathname,
      },
      { find: /^vitest$/, replacement: 'vite-plus/test' },
    ],
  },
  pack: {
    entry: {
      node: 'packages/untainer/src/node.ts',
      web: 'packages/untainer/src/web.ts',
      // the browser's chunk decoder, loaded by the web entry as a worker; zstddec is bundled here
      'decoder-worker': 'packages/untainer/src/web/decoder-worker.ts',
      build: 'packages/untainer/src/build/index.ts',
      kit: 'packages/untainer/src/kit.ts',
      cli: 'packages/untainer/src/cli/index.ts',
    },
    outDir: 'packages/untainer/dist',
    platform: 'neutral',
    fixedExtension: true,
    // the dependencies (unkernel, yaml) are installed with the package, never bundled into dist;
    // node: modules exist only in the Node entry
    deps: { neverBundle: [...packageDependencies, /^node:/] },
    dts: { generator: 'tsgo' },
  },
});
