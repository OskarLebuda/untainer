import { defineConfig } from "vite-plus";

// One config for the whole repository. Run every vp command from the root:
// `vp pack` resolves its entries relative to the current directory.
const vm = process.env.UNTAINER_VM === "1";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    ignorePatterns: ["spikes/**", "**/*.md"],
  },
  lint: {
    ignorePatterns: ["dist/**", "spikes/**"],
    options: { typeAware: true, typeCheck: true },
  },
  test: {
    // Unit tests run everywhere and fast. VM tests boot unkernel: `pnpm test:vm`.
    include: vm ? ["packages/*/test/**/*.vm.test.ts"] : ["packages/*/test/**/*.test.ts"],
    exclude: vm ? [] : ["**/*.vm.test.ts", "**/node_modules/**"],
    testTimeout: vm ? 300_000 : 5_000,
  },
  pack: {
    entry: { index: "packages/untainer/src/index.ts" },
    outDir: "packages/untainer/dist",
    platform: "neutral",
    dts: { generator: "tsgo" },
  },
});
