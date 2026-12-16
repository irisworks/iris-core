#!/usr/bin/env bash
# ============================================================
# check-npm-publish-lite.sh — offline guards before publishing @irisworks/iris-lite.
#
#   bash scripts/check-npm-publish-lite.sh lite-vX.Y.Z
#
# Run from the repo root with the tag checked out. Fails unless:
#   1. the tag looks like lite-vX.Y.Z,
#   2. X.Y.Z equals the version in iris-lite/package.json,
#   3. the tag's commit is reachable from main (MAIN_REF, default origin/iris-lite -
#      iris-lite's own code lives on the iris-lite integration branch, not main,
#      so that is the right ancestry check here; iris-runtime's own copy of this
#      script checks against origin/main instead, for the same reason in reverse).
# With PROPOSED=1 (dry-run rehearsals only) the tag need not exist yet: checks 1
# and 2 run against the checked-out ref and 3 is skipped. The workflow never
# sets it for a real publish.
# "Not already on npm" is a separate workflow step: it needs the network.
# ============================================================
set -euo pipefail

fail() { echo "[check-npm-publish-lite] $*" >&2; exit 1; }

TAG="${1:?usage: check-npm-publish-lite.sh lite-vX.Y.Z}"
MAIN_REF="${MAIN_REF:-origin/iris-lite}"

re='^lite-v([0-9]+\.[0-9]+\.[0-9]+)$'
[[ "$TAG" =~ $re ]] || fail "tag '$TAG' must look like lite-vX.Y.Z"
VERSION="${BASH_REMATCH[1]}"

PKG_VERSION="$(node -p "require('./iris-lite/package.json').version")"
[[ "$PKG_VERSION" == "$VERSION" ]] \
	|| fail "tag is $VERSION but iris-lite/package.json is $PKG_VERSION; bump the version first"

if [[ "${PROPOSED:-}" == "1" ]]; then
	echo "[check-npm-publish-lite] $TAG ok as a proposed tag (version $VERSION); nothing is published from a proposed tag"
	exit 0
fi

git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || fail "tag '$TAG' does not exist in this checkout"
git merge-base --is-ancestor "$(git rev-list -n1 "$TAG")" "$MAIN_REF" \
	|| fail "tag '$TAG' is not on $MAIN_REF; publish only commits that are on $MAIN_REF"

echo "[check-npm-publish-lite] $TAG ok (version $VERSION, on $MAIN_REF)"
