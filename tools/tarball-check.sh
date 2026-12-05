#!/bin/sh
# The package as npm will have it: packed (`pnpm pack`, which resolves workspace: and catalog:),
# installed from the tarball into an empty ES module project with npm, in Docker (Playwright's image: Node
# and the browsers; nothing on the host). Checks that the packed package.json names real
# versions, that `require()` and `import` load every entry, that the CLI starts, and runs the
# README's code: examples/guides/readme/node.ts with node, browser.ts in Chromium from the
# installed files (tools/tarball-page.mjs).
#   sh tools/tarball-check.sh
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=$ROOT/linux-out/tarball
rm -rf "$OUT" && mkdir -p "$OUT"
(cd "$ROOT" && pnpm exec vp pack > /dev/null)
(cd "$ROOT/packages/untainer" && pnpm pack --pack-destination "$OUT" > /dev/null)
cp "$ROOT/examples/guides/readme/node.ts" "$ROOT/examples/guides/readme/browser.ts" \
  "$ROOT/tools/tarball-page.mjs" "$OUT/"
docker run --rm --init --ipc=host -v "$OUT":/t -w /t mcr.microsoft.com/playwright:v1.65.2-noble bash -euc '
  echo "tarball: $(ls untainer-*.tgz) $(du -k untainer-*.tgz | cut -f1) KiB"
  mkdir app && cd app && npm init -y > /dev/null && npm pkg set type=module
  npm install --no-audit --no-fund --loglevel=error ../untainer-*.tgz playwright-core@1.65.2
  node -e "
    const p = require(\"untainer/package.json\");
    const bad = Object.entries({ ...p.dependencies, ...p.peerDependencies }).filter(([, v]) => /^(workspace|catalog):/.test(v));
    if (bad.length) throw new Error(\"unresolved versions: \" + JSON.stringify(bad));
    console.log(\"package.json:\", p.version, JSON.stringify(p.dependencies));
  "
  node -e "const u = require(\"untainer\"); console.log(\"require: ok,\", typeof u.createRuntime)"
  node --input-type=module -e "
    const [a, b, c] = await Promise.all([import(\"untainer\"), import(\"untainer/build\"), import(\"untainer/kit\")]);
    console.log(\"import: ok,\", typeof a.createRuntime, typeof b.build, typeof c.definePlugin);
  "
  npx untainer --help | head -2
  cp ../node.ts . && echo "node.ts: $(node node.ts)"
  cp ../browser.ts ../tarball-page.mjs . && node tarball-page.mjs
'
