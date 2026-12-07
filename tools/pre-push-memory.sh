#!/bin/sh
# pre-push: a push whose commits change the guest's files (src/guest/: unc-helper, the unc scripts)
# or the runtime's out-of-memory handling (src/runtime/oom.ts) runs the memory tests on this
# machine first, in a worker and on the main thread (AGENTS.md, rule 11). Git gives the refs on
# stdin: "<local ref> <local sha> <remote ref> <remote sha>"; $1 is the remote's name.
#
#   sh tools/pre-push-memory.sh REMOTE < REF-LINES
set -eu
remote=${1:-origin}
zero=0000000000000000000000000000000000000000
files=
while read -r _ sha _ _; do
  [ "$sha" = "$zero" ] && continue # a deleted ref
  # the commits the remote does not have yet: a new branch or tag too, not only a fast-forward
  files="$files$(git log --format= --name-only "$sha" --not --remotes="$remote" -- \
    src/guest src/runtime/oom.ts)"
done
[ -n "$files" ] || exit 0
echo "pre-push: this push changes $(echo "$files" | sort -u | tr '\n' ' ')" >&2
echo "pre-push: running the memory tests (AGENTS.md, rule 11), in a worker, then inline" >&2
UNTAINER_VM=memory vp test
UNTAINER_VM=memory UNTAINER_WORKER=0 vp test
