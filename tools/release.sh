#!/bin/sh
# A release, in one command: `pnpm release`.
#
# The release's text is written before, by hand, under `## Unreleased` in CHANGELOG.md, in the
# pull requests that bring the changes. This script checks that the release can go (on main,
# nothing uncommitted, level with origin, CI green on this commit, text under `## Unreleased`),
# shows the text, and runs bumpp (bump.config.ts): it asks for the version, gives the section its
# version and date (tools/changelog.ts), commits `chore: release vX.Y.Z`, tags it and pushes both.
#
# main takes a commit only with CI passed on it (the repository's ruleset "main: checks"); the
# release's commit is new, so its push goes by the owner's bypass of that rule, and git says so
# ("Bypassed rule violations"). That is why CI must be green on the commit before.
#
# The tag starts .github/workflows/release.yml: the package on npm, the GitHub release with the
# section's text, and the site on Cloudflare. Nothing else is done by hand.
#
#   pnpm release                  asks for the version
#   pnpm release --release patch  no question about the version (bumpp's options pass through)
#   RELEASE_SKIP_CI=1 pnpm release   does not ask GitHub whether CI passed on this commit
set -eu
cd "$(dirname "$0")/.."

# Stops the release with a reason.
no() {
  echo "no release: $1" >&2
  exit 1
}

[ "$(git branch --show-current)" = main ] || no "not on main"
[ -z "$(git status --porcelain)" ] || no "uncommitted changes"
git fetch --quiet --tags origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || no "main is not level with origin/main"

if [ "${RELEASE_SKIP_CI:-}" != 1 ]; then
  ci=$(gh run list --workflow ci --commit "$(git rev-parse HEAD)" --limit 1 --json conclusion --jq '.[0].conclusion // "none"') ||
    no "could not ask GitHub for the CI of this commit (RELEASE_SKIP_CI=1 goes on without)"
  [ "$ci" = success ] || no "CI on this commit: ${ci:-running} (RELEASE_SKIP_CI=1 goes on without)"
fi

echo "The release's text, from CHANGELOG.md:"
echo
node tools/changelog.ts notes unreleased || no "write the release's text under \"## Unreleased\" in CHANGELOG.md first"
echo

before=$(git rev-parse HEAD)
pnpm exec bumpp "$@" || {
  if [ "$(git rev-parse HEAD)" = "$before" ]; then
    # nothing was committed: the version and the section's title go back (the tree was clean)
    git reset --quiet --hard "$before"
    no "bumpp stopped before the commit; package.json and CHANGELOG.md are as they were"
  fi
  no "the commit and the tag are made here but not pushed; when the push can go: git push && git push --tags"
}

echo
echo "Pushed. The Release workflow publishes the package, the GitHub release and the site:"
echo "  gh run watch \"\$(gh run list --workflow Release --limit 1 --json databaseId --jq '.[0].databaseId')\""
