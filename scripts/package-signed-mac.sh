#!/usr/bin/env bash
# The .dmg, .zip and latest-mac.yml around apps that are signed and notarized
# already (.github/workflows/release.yml › package-mac), then a look at what a
# user gets: the app out of every one of them.
#
#   scripts/package-signed-mac.sh <folder with mac/ and mac-arm64/>
set -euo pipefail

signed="$1"
# electron-builder keeps a .zip it finds there, whatever app is in it.
if compgen -G 'dist/*.zip' > /dev/null || compgen -G 'dist/*.dmg' > /dev/null; then
  echo "✖ dist/ holds packages already - empty it first" >&2
  exit 1
fi
# x64 first, as electron-builder lists them itself.
for arch in x64 arm64; do
  folder="$signed/mac"; [[ "$arch" == x64 ]] || folder="$signed/mac-$arch"
  pnpm exec electron-builder --mac "--$arch" --prepackaged "$folder/double0.app" --publish never
  mv dist/latest-mac.yml "dist/mac-$arch.yml"
done
node scripts/merge-mac-yml.mjs dist/latest-mac.yml dist/mac-x64.yml dist/mac-arm64.yml
rm dist/mac-x64.yml dist/mac-arm64.yml

tmp="$(mktemp -d)"
trap 'hdiutil detach -quiet "$tmp/volume" 2>/dev/null || true; rm -rf "$tmp"' EXIT
for zip in dist/*.zip; do
  mkdir -p "$tmp/out/mac-$(basename "$zip")"
  ditto -x -k "$zip" "$tmp/out/mac-$(basename "$zip")"
done
for dmg in dist/*.dmg; do
  mkdir -p "$tmp/volume" "$tmp/out/mac-$(basename "$dmg")"
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$tmp/volume" "$dmg"
  ditto "$tmp/volume/double0.app" "$tmp/out/mac-$(basename "$dmg")/double0.app"
  hdiutil detach -quiet "$tmp/volume"
done
[[ "$(ls "$tmp/out" | wc -l)" -eq 4 ]] || { echo "✖ expected a .dmg and a .zip per architecture" >&2; exit 1; }
scripts/check-mac-signature.sh "$tmp/out"
