# Releasing

A release is a version bump, a tag and a GitHub release that holds the
installers. The app checks those releases by itself
(`pro/main/updater/updater.ts`).

Everything is built on GitHub's runners by `.github/workflows/release.yml`:

| What                            | Signed                   |
| ------------------------------- | ------------------------ |
| macOS arm64 + x64               | Developer ID + notarized |
| Windows x64                     | no                       |
| Linux x64 (`.AppImage`, `.deb`) | -                        |

macOS takes three jobs, so that no dependency ever runs beside the certificate:
`build` makes the unsigned apps, `sign-mac` signs and notarizes them with Apple's
tools alone (`scripts/sign-mac-app.sh`), `package-mac` puts the signed apps into
the `.dmg` and `.zip`. The certificate and key are secrets of the `release`
environment: only a `v*` tag the maintainer approved reads them, and only in
`sign-mac`. Never add an install, a package or an action that runs one to it.

The entitlements are `allow-jit` alone (`build/entitlements.mac.plist`): with
library validation on, everything the app loads into itself must carry our
signature - a new native module does, a file downloaded at run time does not.

## Step by step

1. **Notes and version.** Write `releases/<version>.md` (`releases/README.md`),
   bump `package.json` (`npm version --no-git-tag-version X.Y.Z`), and get both
   onto `main` through a pull request with a green _Quality_ run.
2. **Tag** that commit: `git tag -a vX.Y.Z -F releases/X.Y.Z.md`, then
   `git push origin vX.Y.Z`. The _Release_ workflow checks it, makes a **draft**
   release and builds every platform into it. Signing the mac apps waits for the
   approval the `release` environment asks for.
3. **Look at the draft**, then publish it:
   `gh workflow run release.yml --ref vX.Y.Z -f step=publish`. The run refuses a
   draft that misses a platform, an architecture or a file, or whose sizes do
   not match.
4. **Check**: an installed app offers the new version, and updates in place on
   macOS.

**A release candidate** is the same with a version like `0.9.0-rc.1`, its own
bump and its own notes file. It becomes a prerelease: no installed app is
offered it, but an installed candidate is offered the final version.

## When something goes wrong

- **A build failed for a reason outside the code** (a network error, an expired
  Apple agreement): run it again, all platforms:
  `gh workflow run release.yml --ref vX.Y.Z -f step=build`, or only the failed
  jobs: `gh run rerun <run id> --failed`.
- **The code or the workflow is wrong**: fix it and release a new version. A tag
  never moves, and a run uses the workflow of its tag.
- **A published release is bad**: turn it back into a draft
  (`gh release edit vX.Y.Z --draft`). The previous one is the latest again for
  everyone who has not updated. Whoever has waits for the next version - the
  updater never goes back.

Before a release that changes packaging, run the _Package (trial)_ workflow: it
packages every platform and uploads nothing. Its mac app is unsigned - only a
release, or a release candidate, proves signing and notarization.

## Setup

**The repository** - the environment `release`: a required reviewer, deployment
limited to `v*` tags. Rules:
only the maintainer creates `v*` tags; `main` needs a pull request and a green
_Quality_ run. Actions need an approval to run for outside contributors, and the
default token can only read. **Never attach a self-hosted runner** to this
repository: a pull request could run code on it.

**The Apple secrets**, all in the `release` environment, never repository
secrets (any branch's workflow could read those):

| Secret             | Value                                                                  |
| ------------------ | ---------------------------------------------------------------------- |
| `CSC_LINK`         | the _Developer ID Application_ certificate and key, a `.p12` in base64 |
| `CSC_KEY_PASSWORD` | the password of that `.p12`                                            |
| `APPLE_API_KEY_P8` | the text of the App Store Connect `.p8` key                            |
| `APPLE_API_KEY_ID` | that key's id                                                          |
| `APPLE_API_ISSUER` | its issuer id                                                          |
| `APPLE_TEAM_ID`    | the team that signs; another one's signature fails the build           |

Set one with `gh secret set <name> --env release`, which reads the value from
stdin (`base64 -i cert.p12 | gh secret set CSC_LINK --env release`).

**The maintainer's clone** - the `gh` CLI signed in. In the clone
of its own that releases are made from, **and in every older clone of the former
private repository**: `git config core.hooksPath <this clone>/scripts/hooks` - the
pre-push check that refuses to publish other history, denied names and
credentials. It lets pushes to other repositories through.
The clone also needs a public identity of its own (`git config user.name` and
`user.email`): every commit and tag shows it.
The names it refuses are the maintainer's own list, outside the repository:
`~/.config/double0/publish-denylist.txt`, one `sha256:<hash>` a line.

A merge on GitHub's website carries the address set in that account's Settings ›
Emails, and no hook sees it.
