# Contributing

Thanks for helping. Pull requests come from a fork; one maintainer reviews them,
so small and focused gets merged fastest.

## What is welcome

- Bug fixes, with a test that fails without the fix.
- Fixes for Windows and Linux, which get the least testing.
- Small improvements to something that exists.

**Open an issue first** for a new feature, a new tool window or setting, a new
dependency, or anything that talks to the network. It saves you work that might
not be merged.

## Setup

Node 22 and pnpm - see [README › Build from source](README.md#build-from-source).
`pnpm dev` keeps its data in a folder of its own, so it can run beside an
installed double0. Changes under `src/main`, `src/preload`, `pro/main` and
`pro/preload` need a restart of `pnpm dev`; the rest hot-reloads.

## Before you open a pull request

```bash
pnpm quality
```

It runs the type check, lint, format check, the tests and a check for secrets
and machine paths. CI runs the same on Linux and is what counts; a few tests
depend on timing, so on a busy machine rerun a failure alone before chasing it.
Five test files for remote servers are switched off
(`pro/test/skipped-tests.json`): say how you tried a change there.

- **A behavior change brings its test.** Tests sit beside the code
  (`foo.ts` → `foo.test.ts`). Do not delete or loosen an assertion to get
  green; if one is now wrong, say why.
- **Keep the pure part testable**: out of the modules that import Electron.
- **Made-up data only** in tests and screenshots: Emma Wilson
  (`emmaw@example.com`), `acme`, `production-pipeline`.
- **Plain hyphens**, never em dashes, in text, comments and commits.
- **One imperative line per commit**: `Fix the sidebar scroll on session switch`.

Please leave these to the maintainer unless we agreed on it in an issue:
`pnpm-lock.yaml`, binaries, `.github/`, `.claude/` and the `CLAUDE.md` files. A
pull request that needs a dependency says which; the lockfile is regenerated
here.

Using a coding agent is fine. You are responsible for what it wrote: read it,
run it, and be able to explain it.

## License

Your contribution comes in under the [Apache License 2.0](LICENSE), like the rest
of the repository. There is nothing to sign.
