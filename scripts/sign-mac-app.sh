#!/usr/bin/env bash
# Signs and notarizes the unsigned apps electron-builder left in
# <dist>/mac*/ (.github/workflows/release.yml › sign-mac). Apple's own tools and
# nothing else: this runs with the certificate and the notary key in reach, so
# no npm package may run beside it. It must never start anything from the app
# either - the app was built by a job that ran every dependency.
#
#   scripts/sign-mac-app.sh [dist]
#
# CSC_LINK + CSC_KEY_PASSWORD   the certificate (.p12 in base64) and its password,
#                               imported into a keychain of this run's own;
#                               without them the login keychain's is used
# APPLE_API_KEY_P8, APPLE_API_KEY_ID, APPLE_API_ISSUER
#                               the notary key; without them nothing is notarized
#
# scripts/check-mac-signature.sh judges the result.
set -euo pipefail

dist="${1:-dist}"
entitlements="$(cd "$(dirname "$0")/.." && pwd)/build/entitlements.mac.plist"
shopt -s nullglob
apps=("$dist"/mac*/*.app)
[[ ${#apps[@]} -gt 0 ]] || { echo "✖ no .app under $dist/mac*/" >&2; exit 1; }

tmp="$(mktemp -d)"
keychain=""
cleanup() {
  if [[ -n "$keychain" ]]; then security delete-keychain "$keychain" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

from=()
if [[ -n "${CSC_LINK:-}" ]]; then
  # On a hosted runner only: it replaces the keychain search list.
  [[ "${CI:-}" == true ]] || { echo "✖ CSC_LINK is for CI - unset it here" >&2; exit 1; }
  keychain="$tmp/sign.keychain-db"
  password="$(uuidgen)"
  (umask 077 && printf '%s' "$CSC_LINK" | base64 -D > "$tmp/cert.p12")
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security import "$tmp/cert.p12" -k "$keychain" -P "${CSC_KEY_PASSWORD:?}" -T /usr/bin/codesign > /dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
  security list-keychains -d user -s "$keychain" login.keychain-db
  rm -f "$tmp/cert.p12"
  from=("$keychain")
fi
unset CSC_LINK CSC_KEY_PASSWORD

identity="$(security find-identity -v -p codesigning ${from[@]+"${from[@]}"} \
  | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "Developer ID Application: .*/\1/p' | sort -u)"
[[ -n "$identity" && "$identity" != *$'\n'* ]] \
  || { echo "✖ needs exactly one Developer ID Application certificate" >&2; exit 1; }

# Everything gets the hardened runtime and Apple's timestamp; only a program
# takes entitlements, never a library.
sign() {
  local out
  out="$(codesign --force --sign "$identity" --options runtime --timestamp "$@" 2>&1)" \
    || { echo "✖ codesign: $out" >&2; return 1; }
}
sign_program() { sign --entitlements "$entitlements" "$1"; }

sign_app() {
  local app="$1" file kind
  # From the inside out: a bundle's seal covers the signatures below it.
  # Loose programs and libraries first, wherever they are - a signed library
  # that is missed fails notarization.
  while IFS= read -r -d '' file; do
    # A bundle's own binary is signed with its bundle, below: codesign takes it
    # for the whole bundle, whose helpers may not have had their turn yet.
    [[ "$file" =~ \.framework/Versions/[^/]+/[^/]+$ || "$file" =~ \.app/Contents/MacOS/[^/]+$ ]] && continue
    kind="$(file -b "$file")"
    case "$kind" in
      *Mach-O*executable*) sign_program "$file" ;;
      *Mach-O*) sign "$file" ;;
    esac
  done < <(find "$app/Contents" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) -print0)
  for file in "$app"/Contents/Frameworks/*.framework; do sign "$file"; done
  for file in "$app"/Contents/Frameworks/*.app; do sign_program "$file"; done
  sign_program "$app"
  codesign --verify --deep --strict "$app"
  echo "✔ signed $app"
}

pids=()
for app in "${apps[@]}"; do sign_app "$app" & pids+=($!); done
for pid in "${pids[@]}"; do wait "$pid"; done

if [[ -z "${APPLE_API_KEY_P8:-}" ]]; then
  [[ "${CI:-}" != true ]] || { echo "✖ no notary key" >&2; exit 1; }
  echo "no notary key: signed, not notarized"
  exit 0
fi
(umask 077 && printf '%s\n' "$APPLE_API_KEY_P8" > "$tmp/notary.p8")
unset APPLE_API_KEY_P8
notary=(--key "$tmp/notary.p8" --key-id "${APPLE_API_KEY_ID:?}" --issuer "${APPLE_API_ISSUER:?}")

notarize() {
  local app="$1" zip="$tmp/$2.zip" out="$tmp/$2.json" id
  ditto -c -k --keepParent "$app" "$zip"
  xcrun notarytool submit "$zip" "${notary[@]}" --wait --output-format json > "$out"
  if [[ "$(plutil -extract status raw -o - "$out")" != Accepted ]]; then
    echo "✖ Apple refused $app:" >&2
    id="$(plutil -extract id raw -o - "$out")"
    xcrun notarytool log "$id" "${notary[@]}" >&2 || true
    return 1
  fi
  xcrun stapler staple -q "$app"
  echo "✔ notarized $app"
}
pids=()
for i in "${!apps[@]}"; do notarize "${apps[$i]}" "$i" & pids+=($!); done
for pid in "${pids[@]}"; do wait "$pid"; done
