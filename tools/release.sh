#!/bin/bash
# A release, as vercube does it: `pnpm release` (bumpp: version, commit, tag, push; the tag runs
# .github/workflows/release.yml, which publishes), then the CHANGELOG from the commits between the
# last two tags (changelogen), reviewed by hand before it is committed, and the GitHub release
# synced with it.
#   sh tools/release.sh
set -e

pnpm release

LATEST_TAG=$(git tag --sort=-creatordate | sed -n '1p')
PREV_TAG=$(git tag --sort=-creatordate | sed -n '2p')

pnpm changelogen --output CHANGELOG.md --from="$PREV_TAG" --to="$LATEST_TAG"

echo "Review CHANGELOG.md, then press ENTER to commit and push it..."
read -r

git add CHANGELOG.md && git commit -m "docs: write the changelog of $LATEST_TAG" -- CHANGELOG.md && git push

pnpm changelogen gh release
