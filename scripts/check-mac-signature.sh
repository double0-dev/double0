#!/usr/bin/env bash
# Packaging guard, macOS only: every app electron-builder left in dist/ must be
# signed with a Developer ID Application certificate, built with the hardened
# runtime, and carry a STAPLED notarization ticket.
#
# Why each half is checked rather than trusted:
#
# - Signing: electron-builder >= 26.16 no longer falls back to an ad-hoc
#   signature when it finds no identity. It skips signing entirely, the bundle
#   keeps only the linker's stamp on the Electron binary, and Gatekeeper
#   reports "damaged and can't be opened" with no way through (v0.1.2,
#   2026-09-16).
# - Notarization: `notarize: true` in electron-builder.yml is not a promise.
#   With none of APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER in the
#   environment, electron-builder logs "skipped macOS notarization" and the
#   build SUCCEEDS - a correctly signed app that every user still meets as
#   "Apple could not verify this app". The stapled ticket is the only proof.
#
# The ticket is stapled into the .app, which is what the user launches, so the
# .app checks are the hard ones and the dmg is only reported. electron-builder
# leaves the disk image UNSIGNED on purpose (`dmg.sign` defaults to false:
# "Signing is not required and will lead to unwanted errors in combination
# with notarization requirements"), so `spctl` rejects the dmg itself with
# "no usable signature" and that is expected. What matters is the app inside:
# verified 2026-09-18 by re-mounting the dmg with a real com.apple.quarantine
# attribute, where the app still assessed as "accepted / source=Notarized
# Developer ID". Do not "fix" the dmg by turning dmg.sign on.
#
#   scripts/check-mac-signature.sh [dist]
set -euo pipefail

dist="${1:-dist}"
shopt -s nullglob
apps=("$dist"/mac*/*.app)
if [[ ${#apps[@]} -eq 0 ]]; then
  echo "✖ no .app under $dist/mac*/ - package first" >&2
  exit 1
fi
status=0

for app in "${apps[@]}"; do
  echo "▶ $app"
  # `|| true` throughout: an unsigned app has none of these lines, and a
  # failing grep under pipefail would end the script before the verdict.
  info="$(codesign -dvv "$app" 2>&1 || true)"
  authority="$(sed -n 's/^Authority=//p' <<<"$info" | head -1 || true)"
  team="$(sed -n 's/^TeamIdentifier=//p' <<<"$info" | head -1 || true)"
  flags="$(grep -o 'flags=0x[0-9a-f]*([^)]*)' <<<"$info" | head -1 || true)"
  echo "  authority=${authority:-none} team=${team:-none} ${flags:-flags=none}"

  # The linker stamp on a bare Electron binary passes per-file checks but the
  # bundle has no seal: that is exactly the "damaged" build. Note there is no
  # test on a `Signature=` line here - codesign prints that only for an AD-HOC
  # signature ("Signature=adhoc"); a real one prints "Signature size=8982", so
  # requiring `Signature=` rejects every properly signed app. A linker-signed
  # binary has no Authority line at all, which the next check catches.
  if [[ "$flags" == *linker-signed* ]]; then
    echo "  ✖ the bundle was not signed by electron-builder (linker stamp only)" >&2
    status=1
    continue
  fi
  if [[ "$authority" != "Developer ID Application:"* ]]; then
    echo "  ✖ not signed with a Developer ID Application certificate (authority: ${authority:-none})" >&2
    echo "    an ad-hoc or Apple Development signature cannot be notarized and Gatekeeper rejects it" >&2
    status=1
    continue
  fi
  # Notarization is refused outright for a bundle built without it.
  if [[ "$flags" != *runtime* ]]; then
    echo "  ✖ the hardened runtime is off (${flags:-flags=none}) - Apple refuses to notarize this" >&2
    status=1
    continue
  fi
  # With several Developer ID identities in a keychain and no CSC_NAME,
  # electron-builder signs with the first `security find-identity` line - which
  # could be another team's. Only checkable when the expected team is known.
  if [[ -n "${APPLE_TEAM_ID:-}" && "$team" != "$APPLE_TEAM_ID" ]]; then
    echo "  ✖ signed by team ${team:-none}, expected $APPLE_TEAM_ID" >&2
    echo "    set CSC_NAME to pin the right identity (the name WITHOUT the" >&2
    echo "    'Developer ID Application: ' prefix - electron-builder rejects it)" >&2
    status=1
    continue
  fi
  if ! err="$(codesign --verify --deep --strict --verbose=2 "$app" 2>&1)"; then
    echo "  ✖ codesign --verify failed:" >&2
    sed 's/^/    /' <<<"$err" >&2
    status=1
    continue
  fi
  # The stapled ticket is what makes the app open offline and without a
  # warning; its absence is the silent-skip case above.
  if ! err="$(xcrun stapler validate "$app" 2>&1)"; then
    echo "  ✖ no stapled notarization ticket:" >&2
    sed 's/^/    /' <<<"$err" >&2
    echo "    electron-builder skips notarization silently when APPLE_API_KEY," >&2
    echo "    APPLE_API_KEY_ID and APPLE_API_ISSUER are not all in the environment" >&2
    status=1
    continue
  fi
  # What Gatekeeper itself will say on the user's machine.
  assess="$(spctl --assess --type exec -vv "$app" 2>&1 || true)"
  source_line="$(sed -n 's/^source=//p' <<<"$assess" | head -1 || true)"
  if ! grep -q ': accepted' <<<"$assess"; then
    echo "  ✖ Gatekeeper rejects this app:" >&2
    sed 's/^/    /' <<<"$assess" >&2
    status=1
    continue
  fi
  echo "  ✔ Developer ID, hardened runtime, stapled ticket, Gatekeeper accepted (source=${source_line:-unknown})"
done

# The dmg is what users download, but it is the app inside that Gatekeeper
# judges on launch (see the note at the top). Reported, never enforced.
for dmg in "$dist"/*.dmg; do
  if info="$(codesign -dvv "$dmg" 2>&1)"; then
    authority="$(sed -n 's/^Authority=//p' <<<"$info" | head -1 || true)"
    echo "▶ $dmg: signed (${authority:-unknown})"
  else
    echo "▶ $dmg: unsigned (electron-builder's default; the app inside carries the ticket)"
  fi
done

exit $status
