# Releasing

A release is a version bump, a tag and a GitHub release that holds the
installers. The app checks those releases by itself
(`pro/main/updater/updater.ts`).

| What              | Where it is built                                  | Signed                   |
| ----------------- | -------------------------------------------------- | ------------------------ |
| macOS arm64 + x64 | the maintainer's Mac, `scripts/release-mac.sh`     | Developer ID + notarized |
| Windows x64       | GitHub, `.github/workflows/release.yml`            | no                       |
| Linux x64         | GitHub, the same workflow (`.AppImage` and `.deb`) | -                        |

The Apple certificate and key exist only on that Mac. GitHub holds no
secret.

## Step by step

1. **Notes and version.** Write `releases/<version>.md` (`releases/README.md`),
   bump `package.json` (`npm version --no-git-tag-version X.Y.Z`), and get both
   onto `main` through a pull request with a green _Quality_ run.
2. **Tag** that commit: `git tag -a vX.Y.Z -F releases/X.Y.Z.md`, then
   `git push origin vX.Y.Z`. The _Release_ workflow checks it, makes a **draft**
   release and builds Windows and Linux into it (the `release` environment asks
   for an approval first).
3. **macOS**, on the Mac with the tag checked out:
   `scripts/release-mac.sh vX.Y.Z`. It builds, signs, notarizes, checks and adds
   the files to the draft.
4. **Look at the draft**, then publish it:
   `gh workflow run release.yml --ref vX.Y.Z -f step=publish`. The run refuses a
   draft that misses a platform, an architecture or a file, or whose sizes do
   not match.
5. **Check**: an installed app offers the new version, and updates in place on
   macOS.

**A release candidate** is the same with a version like `0.9.0-rc.1`, its own
bump and its own notes file. It becomes a prerelease: no installed app is
offered it, but an installed candidate is offered the final version.

## When something goes wrong

- **A build failed for a reason outside the code** (a network error, an expired
  Apple agreement): run it again. Windows and Linux:
  `gh workflow run release.yml --ref vX.Y.Z -f step=build`. macOS: the script
  again.
- **The code or the workflow is wrong**: fix it and release a new version. A tag
  never moves, and a run uses the workflow of its tag.
- **A published release is bad**: turn it back into a draft
  (`gh release edit vX.Y.Z --draft`). The previous one is the latest again for
  everyone who has not updated. Whoever has waits for the next version - the
  updater never goes back.

Two things to try before a release that changes packaging: the _Package (trial)_
workflow for Windows and Linux, and `scripts/release-mac.sh --dry-run`. Neither
uploads anything.

## Setup

**The repository** - the environment `release`: a required reviewer, deployment
limited to `v*` tags. Rules:
only the maintainer creates `v*` tags; `main` needs a pull request and a green
_Quality_ run. Actions need an approval to run for outside contributors, and the
default token can only read. **Never attach a self-hosted runner** to this
repository: a pull request could run code on it.

**The Mac** - a _Developer ID Application_ certificate (in the login
keychain, or as a `.p12` file the env file names), the
`gh` CLI signed in, and `~/.config/double0/release.env`, readable by its owner
only, with the values the top of `scripts/release-mac.sh` lists. In the clone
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
