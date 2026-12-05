#!/bin/sh
# Stages the repository (tracked files + a compact .git) for copying to the laptop.
set -e
OUT=/mnt/user-data/outputs/ParikshaHub
rm -rf "$OUT" && mkdir -p "$OUT"
git gc -q --prune=now
git pack-refs --all
for f in $(git ls-files); do mkdir -p "$OUT/$(dirname "$f")"; cp "$f" "$OUT/$f"; done
mkdir -p "$OUT/.git"
cp .git/HEAD .git/config .git/description .git/packed-refs "$OUT/.git/" 2>/dev/null || true
mkdir -p "$OUT/.git/objects/pack" "$OUT/.git/refs/heads" "$OUT/.git/refs/tags" "$OUT/.git/info"
cp .git/objects/pack/* "$OUT/.git/objects/pack/"
cp .git/index "$OUT/.git/index"
echo "# git ls-files -i --exclude-standard" > "$OUT/.git/info/exclude"
find "$OUT" -type f | wc -l
