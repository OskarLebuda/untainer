# Working on untainer

untainer turns OCI images into lazily loaded micro-images and runs them as containers on
[unkernel](https://github.com/pithings/unkernel), in Node and in the browser.

## Layout

- `src/`: the package (`src/guest/`: what runs in the guest, with `unc-helper`), `test/`: its
  tests, `examples/`: runnable examples and the guides' code, `docs/`: the site (untainer.dev,
  its own pnpm project), `tools/`: scripts for CI, releases and checks.
- Measurements, their scripts (spikes), the findings about unkernel, the design notes and the
  drafts for other projects live in a separate, private repository, `untainer-spec` (next to
  this one: `../untainer-spec`). Read its `docs/findings.md` before changing anything that
  touches the guest or the format.

## Toolchain

- Vite+ only (`vp`): one `vite.config.ts` at the root. Run every command from the root:
  `vp check`, `vp test` (unit, no VM), `pnpm test:vm` (boots unkernel), `vp pack`.
- No ESLint, Prettier, Husky, lint-staged or separate tool configs.
- Node 24.20+, pnpm 12.

## Releases

- A release's text is written by hand, in `CHANGELOG.md` under `## Unreleased`, in the pull
  request that brings the change: what a user gets, not the list of commits. What is known not
  to work goes under `### Known issues` in the same section.
- `pnpm release` (`tools/release.sh`; on `main`, with CI green) asks for the version, gives that
  section its version and date, commits `chore: release vX.Y.Z`, tags it and pushes. The tag's
  workflow (`.github/workflows/release.yml`) publishes to npm, makes the GitHub release from the
  section, and deploys the site (`site.yml`, which can also be started by hand for a page fixed
  between releases). Only when the owner asks for a release (rule 6).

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
4. All contact with the `unkernel` package goes through the adapter in `runtime/`: `vm.ts`, and
   `vm-node.ts` for `unkernel/node`, which nothing that `src/web.ts` reaches may import.
5. Do not modify unkernel or copy its code (the kernel side is GPL). Missing kernel features
   go to `untainer-spec`'s `docs/findings.md` and a draft issue in its `docs/upstream/`. Drafts never mention
   untainer.
6. Do not publish to npm, open issues or PRs in other repositories, or message third parties
   without the owner's consent.
7. Do not report numbers you did not measure. Every number has a script that reproduces it, in
   `untainer-spec`; the site gives the number with where and when it was measured.
8. Public API and manifest format change only together with the Format page
   (`docs/4.reference/4.format.md`), tests and examples.
9. Prefer the simplest thing that does the job. Ideas outside the current scope go to
   `untainer-spec`'s `docs/ideas.md`.
10. `src/guest/unc-helper.aarch64` is committed. If you change `src/guest/unc-helper.c`, rebuild it with
    the command in its header (Zig 0.16.0); CI checks that the binary matches.
11. A change to the guest's files (`src/guest/`: unc-helper, the unc scripts) or to
    `src/runtime/oom.ts` is pushed only after the memory tests passed on three platforms: macOS,
    and Linux arm64 and x86_64 in Docker (`tools/linux-in-docker.sh`, with
    `PLATFORM=linux/amd64` for x86_64), each in a worker and on the main thread
    (`UNTAINER_VM=memory`, then also `UNTAINER_WORKER=0`; `UNTAINER_VM=1` does not run them). The
    pre-push hook runs them on this machine when the push has such a change
    (`tools/pre-push-memory.sh`); the Linux runs are done by hand, for example
    `sh tools/linux-in-docker.sh 'UNTAINER_VM=memory pnpm exec vp test && UNTAINER_VM=memory UNTAINER_WORKER=0 pnpm exec vp test'`.
