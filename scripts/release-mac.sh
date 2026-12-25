#!/usr/bin/env bash
# The mac half of a release, on the maintainer's Mac (pro/docs/deploy.md): build
# both arches, sign with the Developer ID certificate, notarize, check,
# and add the files to the draft the tag's workflow made. It never publishes.
#
#   scripts/release-mac.sh v0.9.0             # needs the tag checked out, and the draft
#   scripts/release-mac.sh --dry-run          # build, sign, notarize and check, upload nothing
#
# Its values come from an env file OUTSIDE any repository, DOUBLE0_RELEASE_ENV
# (default ~/.config/double0/release.env):
#   APPLE_API_KEY=<path to the App Store Connect .p8>
#   APPLE_API_KEY_ID= APPLE_API_ISSUER= APPLE_TEAM_ID=
# The certificate is the one in the login keychain, or a file:
#   CSC_LINK=<path to the .p12> CSC_KEY_PASSWORD=
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "✖ $*" >&2; exit 1; }

TAG=""; DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    v[0-9]*) TAG="$arg" ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *) fail "unknown argument: $arg" ;;
  esac
done

[[ "$(uname)" == Darwin ]] || fail "run this on a Mac"
for tool in node pnpm xcrun security codesign; do
  command -v "$tool" >/dev/null || fail "missing tool: $tool"
done

VERSION="$(node -p "require('./package.json').version")"
REPO="$(node -p "require('./package.json').repository.url.replace(/^.*github.com\//, '').replace(/\.git$/, '')")"

if [[ $DRY_RUN -eq 0 ]]; then
  [[ -n "$TAG" ]] || fail "name the tag, e.g. scripts/release-mac.sh v$VERSION (or --dry-run)"
  command -v gh >/dev/null || fail "missing tool: gh"
  [[ "$TAG" == "v$VERSION" ]] || fail "package.json says $VERSION, the tag $TAG"
  [[ -z "$(git status --porcelain)" ]] || fail "the tree has changes - a release is built from the tag alone"
  [[ "$(git rev-parse HEAD)" == "$(git rev-parse "$TAG^{commit}" 2>/dev/null)" ]] ||
    fail "$TAG is not what is checked out"
  # The public clone, and the tag as GitHub has it: this never runs from the
  # old private repository.
  echo "refs/tags/$TAG $(git rev-parse HEAD) refs/tags/$TAG 0" | node scripts/check-public-push.mjs "" origin
  remote="$(gh api "repos/$REPO/commits/$TAG" --jq .sha)" || fail "$TAG is not on github.com/$REPO"
  [[ "$remote" == "$(git rev-parse HEAD)" ]] || fail "$TAG on GitHub is another commit"
  gh release view "$TAG" --repo "$REPO" >/dev/null || fail "no release $TAG yet - wait for the workflow's draft"
fi

ENV_FILE="${DOUBLE0_RELEASE_ENV:-$HOME/.config/double0/release.env}"
[[ -r "$ENV_FILE" ]] || fail "no $ENV_FILE - see the top of this script"
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
for name in APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER; do
  [[ -n "${!name:-}" ]] || fail "$name is not set in $ENV_FILE"
done
[[ -r "$APPLE_API_KEY" ]] || fail "APPLE_API_KEY names no readable file"
# electron-builder skips signing without a word when it finds no identity.
if [[ -n "${CSC_LINK:-}" ]]; then
  [[ -r "$CSC_LINK" ]] || fail "CSC_LINK names no readable file"
  [[ -n "${CSC_KEY_PASSWORD:-}" ]] || fail "CSC_KEY_PASSWORD is not set in $ENV_FILE"
else
  # Read whole first: `grep -q` closing the pipe early fails it under pipefail.
  identities="$(security find-identity -v -p codesigning)"
  [[ "$identities" == *'Developer ID Application'* ]] ||
    fail "no Developer ID Application certificate in the keychain, and no CSC_LINK in $ENV_FILE"
fi

# Only the configured output folder is left out of the package: an older dist/
# elsewhere, or files of another version in this one, would end up in a release.
# The app and its background process run from out/ in development.
if pgrep -f "$PWD/out/main/" >/dev/null; then
  fail "a dev app runs from this folder - release from a clone of its own"
fi
rm -rf dist out
pnpm install --frozen-lockfile
# The gate already ran on this commit in CI; here it is the bundle that counts.
pnpm run routes:generate
VITE_OFFICIAL_BUILD=1 pnpm exec electron-vite build
VITE_OFFICIAL_BUILD=1 node scripts/check-main-bundle.mjs
node scripts/check-remote-runtime.mjs
pnpm exec electron-builder --mac --arm64 --x64 --publish never
node scripts/check-app-asar.mjs
scripts/check-mac-signature.sh dist

# What an in-place update checks: the new app must satisfy the requirement of
# the one it replaces.
INSTALLED=/Applications/double0.app
if [[ -d "$INSTALLED" ]]; then
  requirement="$(codesign -d -r- "$INSTALLED" 2>/dev/null | sed -n 's/^designated => //p')"
  for app in dist/mac*/double0.app; do
    codesign --verify -R="$requirement" "$app" ||
      fail "$app would be refused as an update of the installed app"
  done
  echo "✔ accepted as an update of the installed app"
fi

shopt -s nullglob
files=(dist/*.dmg dist/*.zip dist/*.blockmap)
[[ ${#files[@]} -gt 0 && -f dist/latest-mac.yml ]] || fail "nothing to upload in dist/"
if [[ $DRY_RUN -eq 1 ]]; then
  echo "✔ dry run: ${#files[@]} files built, nothing uploaded"
  exit 0
fi
# The yml last: it is what the app reads.
gh release upload "$TAG" "${files[@]}" --clobber --repo "$REPO"
gh release upload "$TAG" dist/latest-mac.yml --clobber --repo "$REPO"
echo "✔ mac files added to $TAG. Once Windows and Linux are in:"
echo "  gh workflow run release.yml --repo $REPO --ref $TAG -f step=publish"
