#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
repo="$work/distribution.git"
git_repo() { git --git-dir="$repo" "$@"; }

python3 bin/init_config.py --distribution --origin https://curatorium.example.com --output "$work/bootstrap.json"
test ! -e "$work/runtimes.json"
# Seed an approved snapshot that differs from the declarations in the source.
python3 - "$work/bootstrap.json" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
data = json.loads(path.read_text())
data["manifests"][0]["security"] += "\nDistribution test fixture.\n"
path.write_text(json.dumps(data))
PY
mix run --no-start bin/export_distribution.exs -- "$work/bootstrap.json" "$repo"
approved=$(git_repo rev-parse refs/heads/approved)

bin/update_distribution "$repo"
develop=$(git_repo rev-parse refs/heads/develop)
test "$approved" = "$(git_repo rev-parse refs/heads/approved)"
test "$approved" != "$develop"
git_repo merge-base --is-ancestor "$approved" "$develop"
test "$(git_repo show "$develop:containers/auth/src/auth_config.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["origin"])')" = https://curatorium.example.com

bin/update_distribution "$repo"
test "$develop" = "$(git_repo rev-parse refs/heads/develop)"

# A reviewed merge advances approved. The candidate must inherit the reviewed commit.
reviewed=$(printf '%s\n' "Review distribution" | git_repo -c user.name=Reviewer -c user.email=reviewer@example.com commit-tree "$(git_repo rev-parse "$develop^{tree}")" -p "$approved" -p "$develop")
git_repo update-ref refs/heads/approved "$reviewed"
bin/update_distribution "$repo"
test "$reviewed" = "$(git_repo rev-parse refs/heads/approved)"
test "$reviewed" = "$(git_repo rev-parse refs/heads/develop)"

git_repo bundle create "$work/initial.bundle" refs/heads/approved
git_repo bundle verify "$work/initial.bundle"
