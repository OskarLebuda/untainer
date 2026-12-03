# Working on untainer

untainer turns OCI images into lazily loaded micro-images and runs them as containers on
[unkernel](https://github.com/pithings/unkernel), in Node and in the browser. Facts about
unkernel and the design decisions taken so far are in `docs/findings.md`. Read it before
changing anything that touches the guest or the format.

## Toolchain

- Vite+ only (`vp`): one `vite.config.ts` at the root. Run every command from the root:
  `vp check`, `vp test` (unit, no VM), `pnpm test:vm` (boots unkernel), `vp pack`.
- No ESLint, Prettier, Husky, lint-staged or separate tool configs.
- Node 24+, pnpm 12.

## Code style

- Single quotes and semicolons; `vp fmt` enforces both.
- Types live in `src/types/` (and `scripts/types.ts` for scripts), never next to logic. Logic
  files import them with `import type`.
- Every function and method has a multiline JSDoc comment with `@param` for each parameter,
  `@returns` (also for `void`), `@throws` where it can throw, and `@yields` for generators.
  Say what the function does and what is not obvious; do not restate its name. `vp lint`
  enforces the tags and, through `tools/oxlint-plugin.js`, that the comment exists and is
  multiline.

## Rules

1. Commits: many small ones, Conventional Commits, title line only, lowercase imperative,
   no trailing period, at most 72 characters, no body, no trailers (no Co-authored-by, no
   tool or model attribution). Types: feat, fix, docs, test, refactor, perf, build, ci, chore.
   Scopes: core, runtime, build, cli, guest, kit, stores, sources, bases. The commit-msg hook
   enforces this. Never bypass hooks (`--no-verify`, `VP_GIT_HOOKS=0`).
2. Only `src/node.ts`, `src/build/` and `src/cli/` (Node only by design) may import `node:`
   modules; everything else must work in a browser. `vp lint` enforces it.
3. The guest is dumb: shell scripts in the guest execute what the host asks. Ordering,
   ports, probes and errors live in TypeScript on the host.
4. All contact with the `unkernel` package goes through one adapter module in `runtime/`.
5. Do not modify unkernel or copy its code (the kernel side is GPL). Missing kernel features
   go to `docs/findings.md` and a draft issue in `docs/upstream/`. Drafts never mention
   untainer.
6. Do not publish to npm, open issues or PRs in other repositories, or message third parties
   without the owner's consent.
7. Do not report numbers you did not measure. Every number points at the script that
   reproduces it.
8. Public API and manifest format change only together with `docs/format.md`, tests and
   examples.
9. Prefer the simplest thing that does the job. Ideas outside the current scope go to
   `docs/ideas.md`.
10. `guest/unc-helper.aarch64` is committed. If you change `guest/unc-helper.c`, rebuild it with
    the command in its header (Zig 0.16.0); CI checks that the binary matches.
