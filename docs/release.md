# Releasing 0.1.0

A checklist for the first release. Nothing here publishes anything: `npm publish`, a GitHub
release and making the repository public each wait for the owner's go.

Status as of 2026-12-05: **not ready**; the open items are marked ✗.

## The npm package

`cd packages/untainer && vp pack && npm pack --dry-run` (2026-12-05, `684fcec`):

| | |
| --- | --- |
| Files | 24: `dist/` (the node, web, build, kit and CLI entries, the decoder worker, their types), `guest/unc-helper.aarch64` and `guest/unc-helper.c`, `THIRD-PARTY.md`, `package.json` |
| Packed | 209.8 kB |
| Unpacked | 621.3 kB |

- ✓ Only `dist`, `guest` and `THIRD-PARTY.md` are listed in `files`: no tests, sources or spikes.
- ✓ `dist/` is built by `vp pack`; dependencies are not bundled, except zstddec in the decoder
  worker (see Licenses).
- ✗ No `README.md` in the package: the npm page would be empty. Write one (what it is, install,
  the five-line example of the site's Getting started, links), or copy the site's first page.
- ✗ No `LICENSE` file, in the package or at the repository's root, though `package.json` says
  MIT. Add the MIT text with the copyright holder's name.
- Before publishing: `vp pack` on a clean checkout, then `npm pack` and install the tarball in an
  empty project, on Node 24, to check the entries (`untainer`, `untainer/build`, `untainer/kit`)
  and the `untainer` binary.

## package.json

| Field | Now | |
| --- | --- | --- |
| `name` | `untainer` | ✓ check that the name is still free on npm right before publishing |
| `version` | `0.0.0` | ✗ `0.1.0` |
| `description` | Containers on unkernel: OCI images as lazily loaded micro-images, run in Node or the browser | ✓ |
| `license` | `MIT` | ✓ (with the LICENSE file above) |
| `author`, `homepage`, `repository` | set | ✓ `homepage` is https://untainer.dev: check that it serves the site |
| `bin` | `untainer` → `dist/cli.mjs` | ✓ |
| `exports` | `.` (node / default), `./build`, `./kit`, `./package.json` | ✓ |
| `engines` | `node >=24` | ✓ |
| `peerDependencies` | `unkernel` `0.3.0-261202-b033dc7` | ✗ a prerelease pinned exactly: a user installs that exact unkernel. Decide whether 0.1.0 waits for an unkernel release, or says so in the README |
| `dependencies` | `yaml` | ✓ |
| `keywords`, `bugs` | missing | ✗ add (`bugs`: the repository's issues) |
| `publishConfig` | missing | optional: `"provenance": true` when published from CI |

## README

- ✗ The repository's `README.md` is one line ("Work in progress"). For 0.1.0: what untainer is,
  a screenshot or the demo's link, Getting started in ten lines, what it does not do (the
  site's Limits), links to the site, `docs/`, the examples and the license.
- The site (`site/`) has Getting started, Concepts, Guides and the Reference; the README should
  point there rather than repeat it.

## CHANGELOG

- ✗ None yet. Start `CHANGELOG.md` at 0.1.0 with one section: what the first release does, in a
  few lines (build, run in Node and browsers, references, stores, volumes, compose, the CLI). The
  commit titles are Conventional Commits, so later entries can be drafted from `git log`.

## Licenses and third-party notices

What the package ships:

| What | License | Where it is said |
| --- | --- | --- |
| untainer's own code, `guest/unc-helper.c` | MIT | `package.json` (and the LICENSE file to add) |
| `guest/unc-helper.aarch64`: statically linked against musl | MIT | `THIRD-PARTY.md` ✓ |
| `dist/decoder-worker.mjs`: zstddec 0.3.4 with Zstandard compiled to WebAssembly | MIT, BSD | `THIRD-PARTY.md` ✓ |

What it does not ship, but uses:

- **unkernel** (peer dependency): installed by the user; its kernel side is GPL. untainer talks to
  it only through its package API (one adapter module) and copies none of its code.
- **The build's toolbox**: `untainer build` downloads Alpine packages (erofs-utils, BusyBox and
  others) into `~/.cache/untainer` and runs them in the VM. They are not in the package; each has
  its own license, recorded in Alpine's package index. Worth a line in the README.
- **Images** a user builds are theirs: `packages.json` lists what each image's package managers
  installed, with licenses (`docs/format.md`), but software installed otherwise is not in it.
- ✓ `yaml` (ISC) is a regular dependency, installed next to the package, not bundled.

## Before the repository goes public

- Scan the tree and `main`'s history for local paths, tokens and keys, and text that is not
  meant to be public, and decide what to rewrite before the first public push (rewriting changes
  every commit hash after the first rewritten one).
- Check the commits' author and committer identities: they become public with the history.
- Push `main` and tags only: `git push --mirror` would also push whatever local refs exist.

## Last steps (each waits for the owner's go)

1. Close the ✗ items above.
2. Verification on the three platforms (`AGENTS.md`), and the nightly workflow once CI runs.
3. Tag `v0.1.0`; `npm publish` from `packages/untainer` (provenance from CI if possible).
4. A GitHub release with the CHANGELOG's section; the site deployed with the release's version.
