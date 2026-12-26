#!/usr/bin/env bash
# Archive gates for CI (OPS-03, NEW-706): block IDs may not disappear, shipped module bytes may not change
# without a version bump, and packing the same source twice must give the same digests.
set -euo pipefail

export PLUGIN_VERSION=0.0.0-ci
export DATABASE_URL=postgresql://pack:pack@127.0.0.1:1/pack
export AUTH_SECRET=packing-only-never-used-at-runtime

# --depth=1 only in a repository that is already shallow: in a full clone it grafts the history, and every
# linked worktree shares that .git.
depth=""
[ "$(git rev-parse --is-shallow-repository)" != true ] || depth="--depth=1"

# Base: PR base SHA, push "before" SHA, or the current origin/main (release, dispatch, new branch).
base="${CI_BASE_SHA:-}"
if [ -z "$base" ] || [[ "$base" =~ ^0+$ ]]; then
  git fetch --no-tags $depth origin main
  base=$(git rev-parse FETCH_HEAD)
  # A branch that does not contain main (a patch of a release) is compared with the last release before it (NEW-2777).
  git merge-base --is-ancestor "$base" HEAD || base=$(git rev-parse "$(git describe --tags --match 'v*' --abbrev=0 HEAD^)^{commit}")
fi
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::base is not a commit SHA"; exit 1; }
git cat-file -e "$base^{commit}" 2>/dev/null || git fetch --no-tags $depth origin "$base"
git cat-file -e "$base^{commit}" || { echo "::error::base commit $base is not available"; exit 1; }
echo "archive comparison base: $base"

CAMPUSOS_BLOCK_IDS_BASE="$base" node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/block-ids.test.ts
node --test scripts/chart-archive-baseline.test.mjs

# Candidate, twice: same source must give the same plugin and core digests.
pnpm pack:all
node scripts/verify-archives.mjs
cp dist/plugins/registry.json first-registry.json
pnpm pack:all
node scripts/compare-digests.mjs first-registry.json dist/plugins/registry.json

# Base tree packed with its own frozen lock, then compared member by member.
base_dir="$(mktemp -d)/base"
trap 'git worktree remove --force "$base_dir" 2>/dev/null || true' EXIT
git worktree add --detach "$base_dir" "$base"
( cd "$base_dir" && pnpm install --frozen-lockfile && pnpm pack:plugins )
node scripts/chart-archive-baseline.mjs --before "$base_dir/dist/plugins" --after dist/plugins
