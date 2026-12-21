#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cc -O2 -Wall -Wextra -Werror priv/workspace_mount.c -o "$tmp/helper"
unshare --user --map-root-user --mount --propagation private bash -euc '
  d=$1
  mkdir -p "$d/data/workspace/context" "$d/outside"
  echo original > "$d/data/workspace/context/marker"
  echo outside > "$d/outside/marker"
  "$d/helper" stage "$d/data" workspace/context "$d/staged"
  mv "$d/data/workspace/context" "$d/data/workspace/renamed"
  ln -s "$d/outside" "$d/data/workspace/context"
  test "$(cat "$d/staged/marker")" = original
  if "$d/helper" stage "$d/data" workspace/context "$d/rejected"; then exit 1; fi
  "$d/helper" release "$d/staged"
  test ! -e "$d/staged"
' bash "$tmp"
