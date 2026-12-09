#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REV=563c38b4d5578dfd9613b99dd8f47fdfab11e163
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
REPO="$TMP/source"
URL=https://github.com/lmob3381-tech/ekspor.git

echo "Fetching omitted Android runtime assets from the public source repository..."
git clone --filter=blob:none --depth 1 --no-checkout "$URL" "$REPO"
git -C "$REPO" sparse-checkout init --cone
git -C "$REPO" sparse-checkout set \
    shared/assets/help \
    shared/assets/fonts \
    shared/assets/emoji \
    shared/assets/effects/thumb
git -C "$REPO" checkout --detach "$REV"

for path in \
    shared/assets/help \
    shared/assets/fonts \
    shared/assets/emoji \
    shared/assets/effects/thumb
do
    mkdir -p "$ROOT/$path"
    cp -a "$REPO/$path/." "$ROOT/$path/"
done

echo "Android runtime assets restored. Continue with the Android build prerequisites documented upstream."
