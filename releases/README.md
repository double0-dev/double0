# Release notes

One Markdown file per version, `releases/<version>.md`, written before the
release and committed with the version bump (pro/docs/deploy.md). It is the body
of the GitHub release, and its `- ` bullets are the notes the app shows with an
update.

Grouped by kind, each group a bold
label on its own line, a blank line, then its `- ` bullets, groups with
nothing in them left out, in this order:

```md
**New**

- Sessions can be renamed from the sidebar

**Improved**

- The Changes tool loads large histories faster

**Fixed**

- A torn-off window no longer loses its tabs after sleep
```

One short line per change, naming what the user sees ("what changed for
you", not commit subjects), no trailing periods, no version line and no
title (the tag is the title). Internal work - workflow, docs, tooling,
dependencies - is not listed. Lead with the change
that matters most.

**The notes are public.** A
security fix or hardening is one generic bullet - `Improved security` or
`Security fixes` - never what was weak, what an attacker could do, or how
the fix works. The details go into a security advisory once people
had time to update.
