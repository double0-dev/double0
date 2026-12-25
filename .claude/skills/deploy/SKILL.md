---
name: deploy
description: Release the desktop app - draft the notes, bump the version, tag it, build macOS here and publish the GitHub release once every platform is in. For the maintainer. Use when the user says deploy, release, ship, or asks for a new version.
---

# Release the app

The process and its reasons are `pro/docs/deploy.md`; read it first. This is how
to run it with the user. Invoking the skill allows the steps below and nothing
else. Three moments need the user's word: the version and notes, pushing the tag,
publishing.

1. **Preflight.** `git fetch origin --prune --tags`; the tree is clean and at
   `origin/main`; `git remote get-url origin` is the public repository and
   `git config core.hooksPath` is `scripts/hooks` - stop otherwise. Run
   `pnpm quality` (Node 25+: `NODE_OPTIONS=--no-experimental-webstorage`) and wait
   for it: a tag whose check fails is spent.
2. **Version and notes.** Read `git log --oneline <last tag>..HEAD` and the diff,
   not the subjects alone. Draft `releases/X.Y.Z.md` by `releases/README.md`:
   what the user sees, a security fix only as "Improved security". Ask for the
   version (patch / minor / major, with the numbers) and the notes in one
   question.
3. **Bump.** A branch with `package.json` and the notes file, committed as
   `Bump version to X.Y.Z`, a pull request, merged by the user once _Quality_ is
   green.
4. **Tag.** `git tag -a vX.Y.Z <merge commit> -F releases/X.Y.Z.md`. Show the tag,
   its commit and the notes, ask, then `git push origin vX.Y.Z`. The user
   approves the `release` environment on GitHub.
5. **macOS.** Check the tag out and run `scripts/release-mac.sh vX.Y.Z` in the
   background (building both arches and notarizing takes a while). On a failure
   report its last lines; never work around a check.
6. **Publish.** When `gh run list --workflow release.yml` is green and the mac
   files are in, show `gh release view vX.Y.Z`, ask, then
   `gh workflow run release.yml --ref vX.Y.Z -f step=publish` and watch it.
7. **Afterwards.** The release page shows it as latest; the installed app offers
   it.

Never move a tag, never upload by hand around a failed check, never print a value
of the release env file.
