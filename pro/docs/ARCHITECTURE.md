# Architecture

double0 is an Electron app with no server: everything it knows lives on the
user's computer. This page is the map. Rules and gotchas are in
`.claude/CLAUDE.md` and `pro/CLAUDE.md`.

## Processes

```
 renderer (React, one per window)
     │  window.api  (src/preload, pro/preload)
     ▼
 main (Electron) ──── database worker (PGlite)
     │  local socket
     ▼
 session daemon ──── one pty per terminal ──── shells and agents
     ▲
     │  the same protocol over the system ssh
 session daemon on a server (optional)
```

- **Main** (`src/main`, `pro/main`) owns windows, git, files, search and every
  connection to the outside. The renderer never reads a file, a token or the
  network itself; it asks over IPC, and each handler checks its caller and its
  payload.
- **The session daemon** (`src/main/daemon`) is the app's own binary started
  detached as plain Node. It holds the terminals, so they outlive the app. The same daemon runs on a server the user adds.
- **The database** is an embedded Postgres (PGlite) in a worker thread. The
  renderer sees tables as live collections; writes go through one generic IPC
  that validates every row.
- **The renderer** (`src/renderer`, `pro/renderer`) is React with a file-based
  router. One workspace is the only screen; a session's view stays mounted while
  another is shown.

## `src/` and `pro/`

`src/` is the workspace and knows no feature of `pro/`. `pro/` plugs in at four
entry points, one per process, each imported by one file:

| Entry           | Imported by                      | Type                                                      |
| --------------- | -------------------------------- | --------------------------------------------------------- |
| `@pro/main`     | `src/main/index.ts`              | `MainExtension` (`src/main/extension.ts`)                 |
| `@pro/preload`  | `src/preload/index.ts`           | `PreloadExtension` (`src/preload/extension.ts`)           |
| `@pro/renderer` | `src/renderer/src/main.tsx`      | `RendererExtension` (`src/renderer/src/lib/extension`)    |
| `@pro/daemon`   | `src/main/daemon/daemon-main.ts` | `DaemonExtension` (`src/main/daemon/daemon-extension.ts`) |

A renderer feature fills slots (a rail tool, a settings section, status bar
items); each slot renders inside a `SlotBoundary`, so a crash in one feature does
not take the window down. The split comes from the time `pro/` was sold
separately. It will be folded into `src/`.

## How an agent's status is known

double0 does not guess from output. It starts each agent with hooks that write
small markers into the terminal's own stream, and
main and the renderer read them. An agent without hooks falls back to activity
and quiet periods.

## What agents may do

A terminal's agent gets the `d0` command (`d0-commands.md`): it can
open the browser, a device, files, tabs and tasks of its own session. Actions
that reach further ask the user. These are guard rails between cooperating
programs of one user, not a security boundary.
