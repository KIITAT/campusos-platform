#!/usr/bin/env bash
# Validate release inputs before any key is exposed (OPS-02, NEW-707).
# usage: check-release-inputs.sh <version> <first_signed_release> <latest-index: signed|unsigned|none>
# The tag v<version> must exist and be reachable from origin/main.
# shortcut: branch-only release for the web revamp (owner 2026-12-21); drop when web-revamp-main merges to main
# (the tag may instead be reachable from origin/web-revamp-main).
set -euo pipefail
version="${1:-}" first="${2:-false}" latest="${3:-}"
re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$'
[[ "$version" =~ $re ]] || { echo "::error::version must be semver without the leading v"; exit 1; }
[[ "$first" == true || "$first" == false ]] || { echo "::error::first_signed_release must be true or false"; exit 1; }
case "$latest" in signed|unsigned|none) ;; *) echo "::error::latest index state unrecognised: $latest"; exit 1;; esac
git rev-parse -q --verify "refs/tags/v$version^{commit}" >/dev/null || { echo "::error::tag v$version does not exist"; exit 1; }
tagc="refs/tags/v$version^{commit}"
git merge-base --is-ancestor "$tagc" origin/main || git merge-base --is-ancestor "$tagc" origin/web-revamp-main \
  || { echo "::error::tag v$version is not reachable from main"; exit 1; }
if [[ "$latest" == unsigned && "$first" != true ]]; then
  echo "::error::the published index is unsigned; run by hand with first_signed_release=true once"; exit 1
fi
if [[ "$latest" == signed && "$first" == true ]]; then
  echo "::error::first_signed_release is only for an unsigned published index"; exit 1
fi
echo "release inputs ok: v$version latest=$latest first=$first"
