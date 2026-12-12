#!/bin/sh
# The commits of this repository carry one address, the owner's: the old one must not come back
# through a machine whose global git config still has it.
#   sh tools/check-identity.sh              the identity the next commit gets (pre-commit hook)
#   sh tools/check-identity.sh A..B         every commit in a range, author and committer (CI)
# In a range the committer may also be GitHub's: it commits what its merge button makes, and
# keeps the author.
set -eu
WANT=o.lebuda@gmail.com
GITHUB=noreply@github.com
if [ $# -eq 0 ]; then
  for var in GIT_AUTHOR_IDENT GIT_COMMITTER_IDENT; do
    email=$(git var "$var" | sed -n 's/.*<\(.*\)>.*/\1/p')
    if [ "$email" != "$WANT" ]; then
      printf 'identity: the commit would have %s <%s>; commits here are from <%s>.\n' "$var" "$email" "$WANT" >&2
      printf '  set it for this repository only: git config user.email %s\n' "$WANT" >&2
      exit 1
    fi
  done
  exit 0
fi
bad=$(git log --format='%h %ae %ce' "$@" | awk -v want="$WANT" -v github="$GITHUB" \
  '$2 != want || ($3 != want && $3 != github)')
if [ -n "$bad" ]; then
  printf 'identity: commits not from <%s> (hash, author, committer):\n%s\n' "$WANT" "$bad" >&2
  exit 1
fi
printf 'identity: %s commits checked, all from <%s>\n' "$(git rev-list --count "$@")" "$WANT"
