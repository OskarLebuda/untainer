# Releasing 0.1.0

A checklist for the first release. Nothing here publishes anything: `npm publish`, a GitHub
release and making the repository public each wait for the owner's go.

Status as of 2026-12-05: **not ready**; the open items are marked ✗, and each waits for the
owner: the copyright holder's name, the history rewrite, the version.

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
- ✓ `README.md` and `LICENSE` in the package (`files` lists them) and at the repository's root:
  what it is, ten lines for Node and for the browser, the status, links to the site and Limits.
  The README's code is `examples/guides/readme/`, checked and run with the guides.
- ✗ `LICENSE` names no copyright holder yet: `[COPYRIGHT HOLDER: to be filled in before the
  release]`, in both copies.
- Before publishing: `vp pack` on a clean checkout, then `npm pack` and install the tarball in an
  empty project, on Node 24, to check the entries (`untainer`, `untainer/build`, `untainer/kit`)
  and the `untainer` binary.

## package.json

| Field | Now | |
| --- | --- | --- |
| `name` | `untainer` | ✓ held on npm by the owner's placeholder (`0.0.0`, published 2026-12-03) |
| `version` | `0.0.0` | ✗ `0.1.0`, in the release commit only |
| `description` | Containers on unkernel: OCI images as lazily loaded micro-images, run in Node or the browser | ✓ |
| `keywords`, `bugs` | set | ✓ |
| `license` | `MIT` | ✓ (with `LICENSE`, once it names the holder) |
| `author`, `homepage`, `repository` | set | ✓ `homepage` is https://untainer.dev: check that it serves the site |
| `bin` | `untainer` → `dist/cli.mjs` | ✓ |
| `exports` | `.` (node / default), `./build`, `./kit`, `./package.json` | ✓ |
| `engines` | `node >=24` | ✓ |
| `dependencies` | `unkernel` `0.3.0-261202-b033dc7` (exact), `yaml` | ✓ unkernel is a dependency, pinned: `npm install untainer` needs nothing else. It is a prerelease, npm's `latest` for unkernel on 2026-12-05. The nightly job `unkernel-latest` runs the tests on the newest unkernel and only reports |
| `publishConfig` | missing | optional: `"provenance": true` when published from CI |

## README and CHANGELOG

- ✓ `README.md`: see above. ✓ `CHANGELOG.md`: one section for 0.1.0, "unreleased" until the
  release commit dates it.

## Licenses and third-party notices

What the package ships:

| What | License | Where it is said |
| --- | --- | --- |
| untainer's own code, `guest/unc-helper.c` | MIT | `package.json`, `LICENSE` |
| `guest/unc-helper.aarch64`: statically linked against musl | MIT | `THIRD-PARTY.md` ✓ |
| `dist/decoder-worker.mjs`: zstddec 0.3.4 with Zstandard compiled to WebAssembly | MIT, BSD | `THIRD-PARTY.md` ✓ |

What it does not ship, but uses:

- **unkernel** (a dependency, installed with untainer): its kernel side is GPL. untainer talks to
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
  ✗ The rewrite to the owner's GitHub `noreply` address is prepared and rehearsed (same tree,
  every commit's message, names and dates kept) and waits for the owner's go; it changes every
  hash, so the hashes `docs/findings.md` and this file cite are updated after it.
- Push `main` and tags only: `git push --mirror` would also push whatever local refs exist.

## Last steps (each waits for the owner's go)

1. Close the ✗ items above: the copyright holder in `LICENSE`, the history rewrite, then the
   release commit (`version` 0.1.0, the CHANGELOG's date).
2. Verification on the three platforms (`AGENTS.md`), and the nightly workflow once CI runs.
3. Tag `v0.1.0`; `npm publish` from `packages/untainer` (provenance from CI if possible).
4. A GitHub release with the CHANGELOG's section; the site deployed with the release's version.
