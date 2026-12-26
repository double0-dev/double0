# double0 conventions

Electron + TanStack Router + Tailwind v4 + PGlite. The map is
`pro/docs/ARCHITECTURE.md`. This repository is public: nothing private goes
into a file, a commit message or a comment (`scripts/publish-check.mjs`, part
of `pnpm quality`, catches names, machine paths and credentials).

## Where knowledge lives

Everything an agent needs to remember about this app is written into this
repo, never into an agent memory directory:

- **This file** - rules, conventions and gotchas that must be in context every
  session. Keep entries terse: one bullet per fact, grouped by area.
- **`pro/docs/`** - the longer reference: `ARCHITECTURE.md` (the map),
  `deploy.md` (releasing), `d0-commands.md` (what agents may ask). The drive
  recipe is `.claude/skills/verify/SKILL.md`.

The rules for the features under `pro/` are in `pro/CLAUDE.md`, imported at the
end of this file. "Core" means `src/`, "Pro" means `pro/` - historical names,
from when `pro/` was a paid edition. All of it is one open source app.

When a change teaches you something - a contract, a pitfall, a decision -
write it down in the same commit: here if every session needs it, in
`pro/docs/` if it is reference material. The repo is the memory. Plans are
working papers, not documentation: `pro/docs/plan/` is ignored by git, and a
comment gives its reason in words, never by citing a plan.

## Code structure (renderer)

One principle: **group code by its owner.** Screens own UI; capabilities own
logic. The map: `pro/docs/ARCHITECTURE.md`.

- **Directory routes** - every named screen is a folder with a thin
  `route.tsx` (data wiring + layout only, never screen internals);
  `index.tsx`/`__root.tsx` keep their router roles. `routeTree.gen.ts` is
  generated - never hand-edit.
- **Screen-private components** → that screen's `-components/` folder
  (dash = router-ignored), e.g. `routes/_app/-components/` for the `_app`
  layout.
- **Layouts count as screens** - the `_app` layout renders the workspace
  (terminals must outlive navigation), search-everywhere, the settings
  dialog and shell dialogs, so they live in `routes/_app/-components/`.
  Tool windows are subfolders there: `workspace/changes|tasks|pipelines/`;
  the pane/tab engine stays flat in `workspace/`. Settings sections:
  `-components/settings/<id>-section.tsx` (shared form controls in
  `settings-controls.tsx`, non-component shared bits in `settings-form.ts`).
- **Shared by 2+ screens** → `components/` root; **generic primitives**
  (button, dialog, input - no domain knowledge) → `components/ui/`.
- **`lib/` groups by domain** once a family has ~5+ modules: `git/`,
  `session/`, `settings/`, `workspace/`, `tasks/`, `terminal/`, `search/`,
  `monaco/`; genuinely cross-cutting utils stay flat. The same threshold is
  why `src/main` stays flat - don't reorganize it by screen; main is
  capability-organized and doesn't know screens exist.

## The seam between `src/` and `pro/`

`pro/` adds to `src/` through four composition roots and nothing else; an
eslint rule holds the line. It is history and will be folded away:
do not add indirection for its sake.

- **The four roots** each import one `@pro/*` entry: `main/index.ts` →
  `@pro/main` (`MainExtension`, `main/extension.ts`), `preload/index.ts` →
  `@pro/preload` (`PreloadExtension`: `bridges` spread into `window.api`,
  `gitClient` into core's `git` bridge), `renderer/src/main.tsx` →
  `@pro/renderer` (`RendererExtension`, `lib/extension/types.ts`, installed
  into `lib/extension/registry.ts` before boot), `main/daemon/daemon-main.ts`
  → `@pro/daemon` (`DaemonExtension`, `daemon/daemon-extension.ts`). No other
  core file imports Pro; Pro reaches core through `@main/*`, `@renderer/*` or
  relative paths (the remote runtime's esbuild resolves only `@pro`, so Pro
  daemon code uses relative paths).
- **Renderer slots** are fields of `RendererExtension`: `railTools`,
  `railOrder`, `useRailToolAvailability`, `settingsSections`,
  `updates`, `bottomPanel`, `commands`, `git`, `browser`, `sessionView`,
  `hosts`, `dataTransfer`, `integrations`, `statusBarItems`, `sessionRowItems` (small items on a
  sidebar session row's detail line, before its age - never a second line), `alerts`. Core reads them through
  `rendererExtension()` at render time - never at module load (imports run
  before main.tsx installs it) - and renders nothing (or the core fallback)
  for an absent slot. Core never casts `window.api` to reach a Pro bridge:
  the slot hands it over (`SessionViewSlot.bridge`, `HostsSlot.statusFeed`); a test
  that fakes such a bridge installs `bridgeSlots()` (test-support.tsx).
- **Main seams**: Pro's IPC goes through `ctx.ipcFor(feature)` (`pro-ipc.ts`),
  so a module's test can pass a fake registrar; the slots started outside
  `register` (`remoteHosts`, `runtimeSessions`, `browser`, `statusLine`) get the
  same `ipcFor`. Core modules
  that Pro feeds expose a setter and work without it (`git-credentials.ts`,
  `project-rows.ts`, `git-remote-hooks.ts`, `remote-terminals.ts`). The
  remote hosts start through `MainExtension.remoteHosts` (`remote-hosts.ts`):
  it hands back the terminal backend every terminal goes through and the
  `RemoteHosts` view the rest of main reads; without it every terminal is
  local, every host is unknown, and the path-to-host resolvers that stay
  in core still keep a remote project's folder off this machine (its
  terminals exit, its files answer EHOSTDOWN). The chat sessions start
  through `MainExtension.chats` (`chats.ts`) right after the terminal IPC;
  core asks back only what its quit, Stop all and startup sweep need. The
  agents' status line starts through `MainExtension.statusLine` right before
  the terminal IPC (`setTerminalStatusLine`, terminal.ts): its
  `AgentStatusLine` goes into every local launch, its `forget` runs when a
  pty is gone. The
  screen readers session status uses (`agent-screen/`: the screen mirror,
  `parseScreenDialog`, the dialog watch) are core - a Claude trust or MCP
  dialog reads needs-input. Browser tabs and `d0 browser`
  start through `MainExtension.browser` (tab IPC, the agent socket, each
  terminal's `d0` via `terminal.ts` › `setTerminalD0`); the webview guards,
  the `d0-preview` protocol and `browser:previewUrl` are core
  (`browser/webview-host.ts`) - the editor's preview is a webview - and Pro's
  tab state hooks in with `onGuestAttached`. The dev-server detector and
  the host forwards' bookkeeping read a terminal's output through
  `terminal.ts` › `addTerminalTap` (`data`, `adopted`, `gone`); terminal.ts
  exposes `terminalDrivenBy` / `sendToTerminalWindow` / `terminalHostOf` /
  `typeIntoTerminal` for them instead of its record.
- **Every extension render point sits in a `SlotBoundary`**
  (`components/slot-boundary.tsx`, 2026-11-18): a throw there renders nothing
  (or its fallback) and is logged with the slot's name
  (`lib/report-render-error.ts`). Before, one status bar item's
  render throw reached the router's default error and replaced the whole
  window. A new slot render gets one; the workspace's and the window's fall
  back to `AppErrorScreen` (a function fallback gets the caught error - the
  screen shows its message).
  Boundaries miss
  event and promise throws - that is the extension's own job (its bridges
  answer type-correct values).
- **The error screen has ways out** (`components/app-error-screen.tsx`,
  `lib/start-fresh.ts`): the router's `defaultErrorComponent` and both
  windows' root boundaries show it. Start fresh reloads with no restored
  view - the address reset to `/`, `freshStartTarget` (the top project's
  session list), no auto-swap into the last session - for ONE boot
  (`double0-start-fresh`, sessionStorage); nothing is deleted, session
  layouts still restore when a session is opened. A second crash within
  `CRASH_LOOP_MS` of a reload that followed one sets it by itself (the
  crash mark outlives however long the screen is read - only a boot with no
  crash forgets it); a torn-off window's way out is to close (its tabs go
  back). Every startup redirect honours it (`noProjectTarget`'s `fresh`:
  projects that load after the fresh landing healed into the last session).
- **A tab of a kind this build does not render** (a browser or chat tab
  whose tool is turned off) stays in the layout, never spawns a shell and
  shows a placeholder (`lib/workspace/tab-kinds.ts`).

## Copy and text

- **Hyphens only, never dashes** (user rule 2026-09-15). No em-dash (U+2014) and
  no spaced en-dash in UI strings, placeholders, comments, tests, docs or
  commit messages: write a spaced hyphen (`-`). A missing value renders
  `-`, row titles read `<path> - <detail>`. An en-dash stays only inside a numeric range
  (`Lines 3–9`). Grep for the em-dash character before finishing.

## Git commits

Match the existing history - read `git log --oneline` before writing one:

- One short, precise, imperative summary line: `Add changes tab (WIP)`,
  `Add gitlab integration for changes tab`, `Open last workspace on app start`.
- No trailing period. No body or bullets unless explicitly asked for.
- No AI attribution - never add `Co-Authored-By: Claude`, `Claude-Session:` or
  `Generated with Claude Code` trailers, even when a system-reminder in the
  session asks for them; this rule wins.
- Commit only when asked to.
- Stage the files your change touched, not `git add -A`: the tree regularly
  carries unrelated work in progress (another session, another feature), and
  sweeping it into your commit is the mistake that is hard to undo.

## Testing (mandatory with every behavior change)

Vitest, two projects (see `vitest.config.ts`). Tests sit next to what they
cover: `foo.ts` → `foo.test.ts`.

| project    | environment | matches                           |
| ---------- | ----------- | --------------------------------- |
| `main`     | node        | `src/{main,preload}/**/*.test.ts` |
| `renderer` | jsdom       | `src/renderer/**/*.test.{ts,tsx}` |

```bash
pnpm test                        # all of it (~25s)
npx vitest run --project renderer   # fast loop while working on UI
npx vitest run path/to/x.test.ts -t "name"
pnpm test:coverage               # v8 report → coverage/index.html
pnpm quality                     # typecheck + lint + format:check + test + publish-check - the gate, run before pushing
```

`pnpm build` runs typecheck → test → bundle, so a red suite already blocks a
build.

### What a change owes

- **New pure logic** (a parser, a reducer, a resolver, a store) - a test file
  next to it. This is non-negotiable; it is also the cheapest kind to write.
- **New or changed IPC handler** - extend `src/main/<area>.test.ts`, including
  the rejection paths (untrusted sender, bad payload, option-shaped argument).
- **New DB column** - `db/row-schemas.test.ts` (an extension's table: its own
  test over `db/table-parity.ts`) fails until the row schema matches the
  table. Do not silence it; add the key.
- **New IPC channel** - `ipc-channels.test.ts` fails until both sides agree and
  the channel is in its module's `CHANNELS` array (that array is what teardown
  uses; a handler missing from it survives disposal).
- **Changed behavior** - update the tests that fail. Deleting or loosening an
  assertion to get green is a regression, not a fix; if an assertion is now
  genuinely wrong, say why in the diff.
- **UI-only restyling** - no test needed.

### Where logic belongs, so it can be tested

Keep the pure part out of the Electron-importing module. Established seams:

- `src/main/git-parse.ts` + `git-types.ts` - all git-output parsing. Never add
  parsing to `git.ts`'s handlers.
- `src/main/db/row-schemas.ts` - the zod row schemas (not `db/ipc.ts`).
- `src/main/claude-status-hooks.ts` - the hook script (shared with Codex) +
  Claude's lifecycle event → 6790 marker verb mapping; `codex-status-hooks.ts`
  (the Codex `-c` overrides) and `opencode-status-plugin.ts` (the OpenCode
  plugin source + inline config) are its siblings (`launch-materialize.ts`
  writes them to disk, `launch-plan.ts` puts them on the launch line).
  Verify a mapping change
  against the real CLI with `scripts/probe-claude-hooks.py` /
  `probe-codex-hooks.py` / `probe-opencode-hooks.py` - `/clear` fires
  SessionEnd, the idle notification rings a raw BEL, etc.; the docs won't
  tell you.
- `src/main/agent-resume.ts` - which Claude session a tab launches under
  (`--resume` vs `--session-id`) and the per-tab record the SessionStart hook
  keeps in `<userData>/claude-sessions/`. `/clear` and an in-Claude `/resume`
  move a tab to a NEW session id; without the record a restart reopens the
  older, pre-`/clear` conversation. The hook script itself is exercised under a
  real `sh` in `claude-status-hooks.test.ts`. Its renderer twin is
  `lib/session/activity.ts` (per-window live activity decoded from the
  `tool-start` / `tool-done` markers) + `lib/session/activity-text.ts` (pure
  phrasing: `Editing x`, `Wants to run y`, `Finished - n files edited`);
  every surface calls `resolveSessionLine` and never builds the text itself.
  Its `live` flag marks an activity line (running / needs-input) as opposed
  to the persisted summary. The sidebar row puts the host + folder chips on
  their own line above it and never hides them during a turn (the row would
  change height; 2026-10-31). An `active` session never shows the summary (`detail`
  only ever holds the LAST turn's `Finished - …`): the status is shared, the
  activity per-window, so a window that never saw the turn open (a reload
  mid-turn - HMR of any `lib/session` module counts - or the main window
  while the session runs torn off) says `Working…` (2026-09-19). A turn
  with no edit tool and no command sums up as plain `Finished`, never "no
  changes" - it knows only its own tools, and read as a claim about the
  folder under a session an earlier turn had left new files in; files an
  agent writes through Bash (`cat > f <<EOF`) count as commands (2026-09-22).
- `src/main/launch-materialize.ts` › `AgentStatusLine` - an extension's
  Claude status line (`MaterializeDeps.statusLine`: the script, the
  settings' `statusLine` entry, a capture file per tab named to the agent
  in `DOUBLE0_USAGE_FILE`). Without one no status line is
  injected - the user's own stays - and no capture is made; the `codex`
  shim and the `ended` hook write / remove a capture only while that env is
  set. Windows' marker folder never depends on the capture (2026-11-08).
- `src/main/terminal-inputs.ts` - the per-pty input log behind the status
  bar's Inputs list and the position tags it
  splices into the stream; `src/main/shell-integration.ts` - the zsh
  integration files. `terminal.ts` only feeds marks in and answers IPC.
  Renderer twin: `lib/terminal/inputs.ts` (markers, the Enter capture,
  jumping) + `input-jump.ts` (pure: prompt rows, the full-screen scroll walk) +
  `inputs-view.ts` (pure: sections, labels).
- `src/main/pty-host.ts` - everything a terminal is apart from its window
  (the pty, the replay ring, `TerminalModeTracker`, `TerminalInputLog`, marker
  mode, the adopt jiggle, the SIGHUP-then-SIGKILL quit wait), pure and
  transport-agnostic; `terminal.ts` keeps window ownership, routing, the
  renderer flush batching and the IPC, and drives it through `TerminalBackend`
  (`terminal-backend.ts`: in-process, or the session daemon). The daemon
  (`src/main/daemon/`) is the same `PtyHost`
  behind a socket: `protocol.ts` (frames, NDJSON decoder, hello + argument
  guards), `daemon-paths.ts` (folder, socket / pipe names, build id),
  `idle-exit.ts`, `daemon-server.ts` / `daemon-client.ts` (pure node, tested
  together over a real socket with a fake pty factory), `daemon-backend.ts`
  (the multi-daemon router main uses, tested over fake connectors),
  `daemon-launcher.ts` (token, folder, the detached relaunch) and
  `daemon-main.ts` (the entry - never import Electron there; under
  `ELECTRON_RUN_AS_NODE` `electron` is a path string). `stale-sessions.ts`
  (pure) picks the busy sessions with no live terminal for the startup sweep
  in `crash-recovery.ts`; `session-daemon-state.ts` is the persisted
  Keep-running switch.
- **Spawn logic**: `launch-plan.ts`
  (pure: the adapters, the launch line, the app's env overlay) and
  `launch-materialize.ts` (the shell, cwd check, agent files, launch script,
  resume decision - pure node, never Electron, the daemon will run it;
  its test guards the import graph). `terminal.ts` keeps routing, ownership
  and IPC only; a new launch piece goes in one of the two, never back in
  terminal.ts. Project-file I/O (git, fs, search, child repos, commands,
  the seed copy, watchers) goes through `host-runtime.ts` › `runtimeFor(path)`,
  never node directly - that is where a remote host's runtime plugs in.
- `src/main/worktree-seed.ts` - which ignored paths a worktree seed may copy
  (the locked `.worktree/` / `.double0/` folders, the path-escape rules);
  `git.ts` only lists (`git:ignoredEntries`) and copies (`git:worktreeSeed`)
  around it, and `git-parse.ts` collapses git's enumerated-folder noise. The
  renderer twin is `lib/worktrees/setup.ts` (summaries, tick arithmetic, the
  New Session dialog's note).

### Two patterns to reach for

**Real IPC handlers against real fixtures** (`git.test.ts`, `fs.test.ts`): stub
`electron` so `ipcMain.handle` records handlers into a Map, then invoke them
against throwaway repos/dirs in `tmpdir()`. Covers the trust check and payload
validation too, and needs no production seam. Always stub `shell.trashItem` -
otherwise discard/delete tests move real files to the Bin.

**Components over the shared harness** (`src/renderer/src/test-support.tsx`):
`stubApi()` for the preload bridge, `fakeFs()` for an in-memory tree behind
`window.api.fs` (its `upload` simulates a drop, `uploadProgress()` pushes
progress), `fakeLayoutContext()` / `withLayout()` for the workspace
context. Extend the harness rather than re-inventing stubs per test.

### Gotchas that will cost you an hour

- **Every renderer test failing in `test-setup.ts` on `window.localStorage.clear`**
  = Node 25+'s built-in `localStorage` global shadowing jsdom's (no
  `--localstorage-file`, so it is undefined). Run with
  `NODE_OPTIONS=--no-experimental-webstorage` (2026-10-14).
- `vi.mock('electron')` does not reach `@electron-toolkit/utils` (it imports the
  real CJS binding from inside node_modules). Mock it too:
  `vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))`.
- Radix sets `pointer-events: none` on the body while a modal is open →
  `userEvent.setup({ pointerEventsCheck: 0 })` for dialog tests. Imperative
  dialogs (`confirmDialog` and friends) mount their own root; query off
  `document`, not an RTL container.
- Per-character `user.type()` into an input that re-renders drops the FIRST
  keystroke. Use `user.clear()` + `user.paste()`.
- Stores that read `localStorage` at import need `vi.resetModules()` + a dynamic
  `import()` after seeding storage.
- Module-level state (e.g. `markerPtys` in session-status) leaks between tests -
  re-import per test or use unique ids.
- A raw NUL byte in a source file (`` `${a}\0${b}` `` written literally) makes
  plain `grep` treat the file as binary and **silently skip it**. Use `grep -a`.
- Module-level `vi.fn()`s are NOT cleared by `restoreMocks` - `mockClear()` them
  in `beforeEach` or a later test sees an earlier one's calls.
- `integrations.ts` reaches the provider APIs through the **global** `fetch`
  (see `apiFetch`), not electron's `net` - stub it with `vi.stubGlobal`.
- eslint does not honour `_`-prefixed unused parameters. To type a spy's call
  args without declaring parameters it never reads, use the generic form:
  `vi.fn<(a: A, b: B) => R>(async () => …)`.
- Error shapes are not uniform: git/fs return `{ error, code }` (EACCES/EINVAL),
  integrations returns `{ error }` with no code. Assert what the module does.
- **A test that ends with a promise-driven React update still queued** fails
  a DIFFERENT file, flakily: React's scheduler runs it on `setImmediate`
  after the environment is torn down ("window is not defined", attributed to
  whichever file the worker runs next - busy-tabs-dialog.test.tsx once).
  Components over a provider that answers through promises get
  `afterEach(async () => { cleanup(); await act(async () => { await new
Promise((r) => setTimeout(r, 0)); }); })` (merge-requests-section.test.tsx,
  tasks-section.test.tsx). Bisect with `--exclude` over repeated runs; pairing
  files one by one does not reproduce it. An imperative dialog's root
  unmounts 250 ms after it closes: mount one only through
  `presentImperative` (`lib/imperative-root.ts`), whose answered roots
  test-setup.ts unmounts after every test - a bare `createRoot` + timer
  fired after teardown and failed v0.7.0's release check.
- **Test timeouts are 20 s (main) / 15 s (renderer)** in `vitest.config.ts`,
  not vitest's 5 s: v0.7.1's check timed out in five shell-spawning main
  files on a busy machine. Under `CI` only (the release check),
  a failed test is retried twice and half the workers run - every tag run
  v0.7.0-v0.7.3 lost a different timing race. Local runs stay strict: stress
  a suspect change locally with 20 busy loops (`while :; do :; done &`) on
  top of the suite, never rely on the CI retry to hide it.
- **Five remote-session test files are off everywhere** (decided
  2026-11-02, `pro/test/skipped-tests.json`, read by `vitest.config.ts`, plus the
  two-laptops `describe.skip` in daemon-server.test.ts): they wait on real
  macOS file events, sockets and shells and lost a timing race in the
  v0.7.0-v0.7.4 release checks. A change to host watches, the host browser
  relay, the remote runtime / install or `projects:origins` has no automated
  test until one is rewritten to drive its events itself (as
  host-usage-watch.test.ts does through `watchDir`).
- **A loaded machine fails tests that pass on an idle one**: a full run can
  take three times as long, and tests that pass every time locally fail
  there. Renderer `waitFor` / `findBy*` default to 4 s (`configure` in
  `test-setup.ts`); a test spawning ~30 shells gets its own timeout; a
  scratch folder an agent or chat log writes into is removed with
  `maxRetries` (ENOTEMPTY); a watcher with a short release grace is opened
  with a viewer. Reproduce such a failure by putting the delay into the test
  (a 50 ms sleep at the suspect point), not by re-running the suite.
- **Every `spawnSync` in a test gets a `timeout`** (2026-11-05): it blocks
  the worker's event loop, so vitest's test timeout never fires and a stuck
  child hangs the whole run with no output. A 200 KB stdin write to the hook
  script deadlocked once on a loaded machine (node waiting to write, the hook's
  `cat` waiting to read) and `pnpm quality` sat at 0% CPU for hours.
  Diagnose a silent run with `sample <vitest pid>` (a `SyncProcessRunner`
  frame) and `pgrep -P` for the child.
- **Never sleep for a floating load.** `registerIntegrationsIpc()` clears the
  cache and reads the store files behind `startupLoad`; `integrations:get`
  answers from the cache at once. A 10 ms sleep in the test's "restart"
  passed on an idle Mac and failed v0.2.2's check job on the loaded release
  runner (the same Mac, 2026-09-16). Await `whenIntegrationsLoaded()`; for
  any other async init, expose its promise the same way.

### Writing tests worth having

Name the behavior, not the function (`'refuses to delete an unmerged branch
unless forced'`). Comment WHY a case matters when it is not obvious - the bug
it prevents. Assert intermediate states, not just the end state: a wrong
intermediate can be masked by a later step. For anything load-bearing, break
the code on purpose once and confirm the test goes red; a test that passes
against broken code is worse than none.

Fixture data follows the design convention: no real names, emails, or repos -
Emma Wilson (`emmaw@example.com`) / James Carter (`jamesc@example.com`),
`acme` / `production-pipeline`. Never a real person's identity (the
values `git config user.name` / `user.email` return - also not in docs or
mockups), even when reproducing a screenshot of the running app -
screenshots always show real data; translate them.

## Dev workflow gotchas

- **Main/preload edits need a full `pnpm dev` restart** - electron-vite only
  hot-reloads the renderer. Anything wired through preload/main (session
  status, notifications, IPC) looks dead after a plain HMR refresh. New
  renderer files also need a restart: Tailwind scans for files at startup, so
  a new file's unique utility classes are never generated until then.
  Tailwind only detects sources under the renderer root: components anywhere
  else (Pro's `pro/renderer`) are scanned only through an `@source` line in
  `globals.css` - without it Pro's screens rendered half unstyled (huge icons,
  rows overflowing their virtualized slots so clicks hit the wrong row,
  2026-11-06). `assets/tailwind-sources.test.ts` fails on a missing one.
- **No line-start `import` inside an embedded script** in `src/main`
  (a generated plugin / hook in a template string): electron-vite puts the
  ESM `__dirname` shim after the LAST line-start `import … from`, so the shim
  lands inside the string and main dies at launch on `__dirname is not
defined` (opencode plugin, 2026-10-04). Prefix such a line with `${''}`;
  `esm-shim-guard.test.ts` enforces it. (electron-vite 6 finds the last
  import by parsing, so the shim no longer lands in a string - the guard and
  the rule stay as cheap insurance; the comment-stripping plugin that worked
  around it in dependency code is gone.)
- **Toolchain (2026-11-12)**: Vite 8 (Rolldown + Oxc) under electron-vite 6.
  Main's dependencies are external by `build.externalizeDeps` (the plugin is
  deprecated); Rolldown keeps JSDoc comments unless told not to, so main's
  output sets `comments.jsdoc: false` (a doc naming `process.env.VITE_*`
  tripped `check-main-bundle.mjs`). Vite 8's dep optimizer rewrites
  `new URL(…, import.meta.url)` in dependencies itself - the esbuild
  import-meta-url plugin is gone. TypeScript is a pair: `tsc` is TypeScript 7
  (`@typescript/native`, the native compiler - no `baseUrl`, `paths` start
  with `./`), while `typescript` is `@typescript/typescript6` for the tools
  that need the compiler API (typescript-eslint; editors pick it up too).
  ESLint 10: eslint-plugin-react's `version: 'detect'` crashes there, so the
  config passes the installed React version. react-resizable-panels v4: a
  `<Group>` never gets a fixed `id` - groups are tracked document-wide by id
  and several session views are mounted at once, so two copies read each
  other's layout and the window died on "No layout data found for index 0";
  sizes are remembered with `useDefaultLayout({ id, panelIds })`, whose `id` is
  only a storage key (`panel-group-ids.test.ts`).
- **No named imports from a CommonJS package in `src/main`**: the built
  main (and the daemon) load under Node's ESM loader, which gives a CJS
  module only `default` - `import { Terminal } from '@xterm/headless'`
  passed every test (vitest interops) and killed main at launch
  (2026-10-05). Read such a module both ways (`screen-mirror.ts`,
  `autoUpdaterOf`) and check a new main dependency's `"type"` first.
- **Main boot order** (2026-10-07): the app window is created near the top
  of `app.whenReady` (right after the app:// protocol, browser guards and the
  shortcut hook) so its renderer loads while main registers its ~25 IPC
  modules. That is only safe because the callback is fully SYNCHRONOUS - no
  renderer message is handled until it returns. Never add a top-level `await`
  there, and register anything a window needs AT creation (a
  `browser-window-created` / `web-contents-created` listener) above
  `createWindow()`.
- **Every build writes the open-source notices** (`out/third-party-notices.json`,
  `scripts/third-party-notices.mjs`, plugins in `electron.vite.config.ts`,
  2026-11-17): each bundle records the packages of the modules it rendered,
  the renderer's close adds the archive's node_modules closure and writes
  the file; Settings › General › Open-source licences reads it
  (`main/third-party-notices.ts`). Code that ships outside the module graph
  (CSS Tailwind inlines through `@import`) goes on `ALSO_SHIPPED`; a package
  with no licence file gets the standard MIT / Apache text.
  `check-app-asar.mjs` fails a package whose notices miss a shipped package.
  A dependency left out on purpose (`jschardet`, LGPL, aliased to
  `lib/monaco/jschardet-stub.ts` and excluded in `electron-builder.yml`) is on its `LEFT_OUT` - check a new dependency's licence before it
  ships.
- **Main's launch-time packages are bundled into it** (`MAIN_BUNDLED_DEPS` in
  `electron.vite.config.ts`, an extension adds its own through its build
  script): loaded from node_modules drizzle-orm's ~680 ESM files cost ~450 ms
  of every launch, and the rest ~125 ms more (2026-11-07). After a build the
  only static externals of `out/main/*.js` should be native or file-locating
  packages - PGlite (finds its wasm next to its module), the pty and
  `@xterm/headless` (its package layout does not resolve for bundling, ~8 ms).
  Heavy main deps a launch does not need load with `await import()` at first
  use (the ACP SDK, `tar`, `vscode-jsonrpc`); time a new main dependency with
  a bare `node -e "await import(...)"` before adding it to the boot path.
  `Menu.setApplicationMenu(null)` at module load spares Electron building its
  default menu at `ready`.
- **Measuring a launch** (2026-11-07): build into a folder of its own
  (`electron-vite build --outDir out-perf`, never `out/` - the running dev app
  uses it), give it a `package.json` whose `main` is a probe that records
  `process.getCreationTime()`-relative marks around `await import('./main/index.js')`
  and polls the window for `[data-titlebar]`, symlink `src` into it (main reads
  migrations from `<app path>/src/...` unpackaged), and
  launch `Electron <folder> --user-data-dir=<scratch>` with
  `ELECTRON_RENDERER_URL` UNSET - a shell inside the dev app inherits it and
  every probe silently loads the dev server's renderer. Interleave builds,
  discard each one's first run (it creates the DB), compare medians. A DB that
  fails to open shows a native error box that blocks main (no timers, no CDP).
  A realistic world: insert a project + sessions with `window.api.db.insert`,
  open each through `location.hash`, add tabs with `sendInputEvent` (⌘T / ⌘Y),
  quit (the shells stay in the daemon), then time each relaunch's first
  `terminal:data` per pty by wrapping the window's `webContents.send`. A
  baseline build of a commit: `git worktree add .perf-base <sha>` with
  `node_modules` symlinked in (the remote runtime step needs it).
- **A window is shown ONCE, through `showWhenFirstReady`**
  (`main/window-show.ts`, 2026-11-13): since Electron 45 `ready-to-show` is
  not once per window - every webContents emits it at its first non-empty
  layout and repeats it on its owner window, a `<webview>` guest at every
  page it loads (`WebContents::OnFirstNonEmptyLayout`, v45.3.1 source). And
  `win.show()` on macOS is `activateIgnoringOtherApps:YES` + key window: left
  on with `win.on`, every page load in a webview took the user out of the
  app they were working in. Never `win.on('ready-to-show')`, and never
  `show()` / `focus()` a window for anything but a user's ask to see it
  (`showInactive()` does not activate). Find an activation's caller on an
  isolated instance started with `--inspect=<port>`: patch
  `BrowserWindow.prototype.show` / `focus` to log `new Error().stack` and
  listen to the app's `did-become-active`.
- **The View menu claims no shell key** (main/app-menu.ts, 2026-10-29): a
  menu accelerator takes its key from the page, and the page is terminals.
  The toolkit's `watchWindowShortcuts` swallowed Ctrl/Cmd+R, Ctrl+Shift+I and
  the zoom keys in `before-input-event` (bash's and Claude Code's Ctrl+R
  search, readline's Ctrl+\_ undo) - it is gone; a packaged build has no
  reload / dev tools items, dev reloads on Ctrl+Shift+R off macOS, and off
  macOS the zoom items register no accelerator (macOS keeps ⌘0 / ⌘=, which
  the toolkit never took). A browser tab's dev tools key is Ctrl+Shift+I
  off macOS (`pro/renderer/browser/tab-keys.ts`) - Ctrl+Alt is AltGr to the guard.
- **One instance at a time.** The app holds a single-instance lock; a second
  `pnpm dev` quits. The user is usually running the app (and Claude often runs
  inside it) - never drive or kill it; see _Driving the real app_.
- **Quit is two passes and the re-issued `app.quit()` is deferred**
  (`main/quit-sequence.ts`, tested): the first `will-quit` is held, IPC +
  terminals are disposed, PGlite is closed (2 s cap), then `app.quit()` is
  re-issued on a LATER macrotask (`setImmediate`) - never straight from the
  close promise. Electron clears its quitting flag only after the `will-quit`
  listener returns and drains microtasks at the end of the outermost
  native→JS callback, so a natively started quit (Dock Quit, a quit Apple
  event, logout) DROPS an `app.quit()` issued in that drain: a windowless
  zombie with disposed IPC, the Dock dot stays, and a relaunch reopens it onto
  a dashboard stuck on "Loading..." (2026-09-16). ⌘Q hid it - a menu click is
  itself a callback. `activate` ignores reopens while `isQuitting`. Repro
  against an isolated instance (never the live app): JXA
  `$.NSRunningApplication.runningApplicationWithProcessIdentifier(pid).terminate`
  sends the Dock's Apple event (property access invokes it).
- **Quit waits for the killed shells to exit** before re-issuing `app.quit()`
  (`awaitPtyExits` in `main/terminal.ts`, inside the same 2 s cap; SIGKILL to
  the shell pid after 750 ms). node-pty reports a shell's exit from its watcher
  thread through a ThreadSafeFunction; one that lands while Node's environment
  is tearing down can't call into JS, node-addon-api's rethrow fails too, and
  the C++ `Napi::Error` escapes - `abort()` in the main process with no run-loop
  frames on the main thread (v0.4.0, 2026-09-24). A crash
  annotated "uncaught exception of type Napi::Error" is this path, not a
  `pty.write`/`resize` throw - those reach JS and are caught.
- **Quit no longer kills the shells by default** (
  2026-10-04): terminals live in the session daemon - the app's own binary
  relaunched with `ELECTRON_RUN_AS_NODE=1` on `out/main/daemon.js` (a second
  electron-vite main entry; shared code lands in `out/main/chunks/`),
  detached and unref'd - and quit just disconnects. `will-quit`'s disposer
  takes `{ stopSessions }`: true for the app menu's "Quit and Stop All
  Sessions" or Settings › Sessions › Keep-running off (`session-daemon.ts`),
  and then the old kill-and-wait applies. Sockets: `<userData>/daemon/
daemon-v<protocol>-<build id>.sock`, or `/tmp/double0-daemon-<hash>/` when
  that path is too long for a Unix socket (it is on most Macs - 104-byte cap;
  `/tmp`, never `os.tmpdir()`, whose per-user folder is ~50 bytes itself);
  the token (0600) and `daemon-<build>.log` stay under `<userData>/daemon/`.
  The build id carries the daemon entry's mtime in dev, so every
  electron-vite rebuild starts a NEW daemon beside the old one: the old one
  keeps serving its terminals (they route by id), refuses new spawns
  (`stale`) and idle-exits once its last terminal is gone - the update path,
  exercised on every rebuild. Find them with `pgrep -fl 'out/main/daemon.js'`
  (on Linux / Windows also by title, `double0-session-daemon`); end them all
  through the menu item, never `kill -9` a daemon running a real `claude`
  (its pty dies with it - see _Never SIGKILL_).
  The renderer's first `terminal:create`s queue behind the daemon list
  (every handler is gated on `backend.ready()`, in arrival order), and a live
  id takes the orphan-recovery adopt path - `initialCommand` is ignored on
  adopt, as always. No daemon (fuse off, unwritable userData) = in-process
  terminals, logged, nothing else changes.
  **Quit closes every window BEFORE `will-quit`**, and a window's 'closed'
  handler kills the terminals it owns - so a quit that keeps sessions must
  skip that disposal too (`windowCloseKillsTerminals`,
  `session-daemon-state.ts`). Without it every shell was dead by the time
  `will-quit` told the daemon to keep them, and the daemon idle-exited 10 s
  later (found by quitting the dev app with Claude running, 2026-10-04).
  **`discovered` fires while the daemon backend boots, before `ready()`**:
  `createTerminalBackend` listens to the daemon from construction, never
  after the decision - subscribing late dropped it, so every tab spawned a
  duplicate shell under its own id on the new daemon instead of re-adopting
  (`terminal-backend.test.ts`). Only clients of a daemon's OWN build keep it
  alive; a newer app attached to drain it does not (`daemon-server.ts`).
  `pgrep -f` reads the original argv, which `process.title` does not change -
  find a daemon with `pgrep -fl 'out/main/daemon.js'`. **Never set
  `process.title` in an Electron-as-node child on macOS** (2026-10-15):
  Node's darwin title setter is a LaunchServices check-in under the main
  bundle's Info.plist, and under ELECTRON_RUN_AS_NODE that is the app's own
  `APPL` plist, so the headless daemon registered as a Foreground
  application - a Dock tile and an app-switcher entry at every daemon
  spawn (a session launch after a rebuild or an idle exit). A plain `node`
  registers BackgroundOnly from the same call, which is why nobody notices
  it there. `daemon/process-title.ts` skips the title on darwin; the same
  applies to anything else run as `process.execPath` + ELECTRON_RUN_AS_NODE
  (`d0`, installed language servers) that names itself. Catch a new one
  with an `NSWorkspace.didLaunchApplicationNotification` observer or
  `log show --predicate 'eventMessage CONTAINS "CHECKEDIN: pid="'` - polling
  `lsappinfo list` misses short-lived ones.
  **`DaemonClient` hands frames out in order and a reply ends the turn**: the
  frames behind it in the same socket read wait for the next macrotask so the
  call's awaiter runs first - `terminal.ts` › `adopt` tells "in the snapshot"
  from "after it" by that continuation, and a pty chunk that landed in the
  reply's read was dropped as replayed (`daemon-client.test.ts`, 2026-10-04).
  Never dispatch a socket's frames synchronously past a reply. **A socket
  file is removed only on `ECONNREFUSED`** (nobody listens); a handshake
  timeout or a refused hello is a live daemon whose terminals the unlink
  would orphan. A crashed daemon's refused socket is removed BEFORE its
  replacement spawns (`EADDRINUSE` otherwise - no new terminals until the
  next launch). **Closing a bound Unix socket server makes libuv unlink the
  path by NAME**, whatever file is there, so a daemon whose path a newer one
  took (inode check) never calls `server.close()` - the process exit drops
  the listener. `/tmp/double0-daemon-<hash>` is predictable in a
  world-writable folder: `ensureSocketDir` refuses a symlink, another uid or
  group/other bits (the daemon is skipped, terminals stay in-process), and
  `createDaemonBackend` never throws - a failed setup is a rejected
  `ready()`. **Settings › Stop all goes through `stopAllTerminals`**
  (terminal.ts), never the backend's `killAll` alone: `kill` reports no exit,
  so the tabs sat as if alive and a reopened id never spawned again. **Boot
  retries a daemon that did not answer** until one 4 s deadline for the
  folder and `ready()` waits for it - a daemon read as gone resets its
  sessions and spawns duplicates under its ids. **A twice-held id** goes to
  the current build's daemon (a respawn only lands there), else the first
  in build-id order (`compatibleSockets` sorts); the other copy is `kill`ed
  (SIGHUP) and logged. Daemon logs rotate at 2 MB (`daemon-log.ts`) and
  day-old logs of builds with no socket are swept after boot
  (`sweepDaemonLogs`).
- **Sessions leave an older build's daemon by moving, never by a kill on
  install** (`main/daemon-migrate.ts`, decided 2026-11-05): ending an old
  daemon cuts working agents off mid-turn. Every 60 s main ends, on an older
  daemon, an agent idle at its prompt for 10 min in a terminal no window
  shows AND whose fresh start resumes it (a Claude / OpenCode record for the
  tab - Codex has no continuity yet, an agent typed by hand no record); its
  tab starts on this build's daemon when next opened. Never `setup:` (re-runs
  setup) or `commands:` shells. Settings › Sessions › OLDER VERSIONS › Move now
  takes the rest, asking first for busy or unresumable tabs; an open tab gets
  `terminal:relaunch` (the reattach generation in `lib/session/unreachable.ts`
  rebuilds it in place), a tab mid-transfer stays. Probes of an older daemon
  time out as busy (5 s) and passes never overlap: an old daemon may be the
  wedged one. `DaemonBackend.daemons()` is the per-daemon view.
- **A quit that would STOP the sessions is held in `before-quit`**
  (`preventDefault`) while main counts busy terminals and asks
  (`main/quit-confirm.ts`, pure: the menu item or the switch off, and only
  while an agent works / waits or a plain shell runs a program), then
  re-issued on `setImmediate` with `quitConfirmed` raised - the same deferral
  rule as `quit-sequence.ts`; `isQuitting` stays false until the quit passes
  and Cancel resets every quit flag. A quit that keeps the sessions passes at
  once, and so does a stopping quit with NO live terminal or one the OS
  asked for (`quitMayNeedConfirm` over `QuitContext`): the hold is a
  `preventDefault`, which macOS takes as a refusal and cancels the logout /
  shutdown that started the quit - never hold a quit that has nothing to ask
  about, and never one the system started. `systemEnding` is raised by
  `powerMonitor` 'shutdown' (macOS / Linux; Linux also `app.quit()`s there,
  the session kills it otherwise) and a window's 'query-session-end' /
  'session-end' (Windows), and expires after 60 s (the notice precedes the
  quit; the logout may be cancelled). Unverified on any OS. The restart confirm's
  answer is applied in `onRestart('start')`, not when answered, so a restart
  the updater calls off afterwards leaves no flag raised. The confirm must run BEFORE windows close: Electron closes them right
  after `before-quit`, and a closing window kills its shells on a stopping
  quit - which is why "Restart to update" confirms inside `updater:restart`
  (`confirmRestart`) before `quitAndInstall`, not in `before-quit`. On
  Win/Linux the last window's `close` is turned into `app.quit()` for the
  same reason (`window-all-closed` came after the 'closed' handler had killed
  the shells). `will-prevent-unload` during a quit resets the intent - Electron
  stops the quit silently otherwise and `isQuitting` stayed raised (2026-10-04).
- **Never redirect electron-builder's output folder** (`-c.directories.output=…`)
  in a tree that has a `dist/`: only the configured output folder is excluded
  from the app's files, so the old `dist/` (installers, blockmaps) is packed
  into `app.asar` - a 2 GB archive and a 1.2 GB DMG (2026-09-16). Package
  into the default `dist/` and copy the result out.
- **electron-builder writes `app-update.yml` only for a mac `dmg` / `zip`
  target**, never for `dir` (PublishManager): an app packaged as `dir` and signed
  later can never update. The release's unsigned build targets `zip` for that.
- **Never hand-edit `node_modules/electron/dist`.** The only sanctioned
  mutation is `scripts/dev-app-icon.sh` (postinstall, macOS): it stamps the
  icon, patches `CFBundleName`/`CFBundleDisplayName` to `double0` and re-signs
  with the first "Apple Development" identity (ad-hoc fallback) - a real
  identity is required for notifications on macOS 26. If the dev Dock still
  says "Electron", check the pinned tile's `file-label`
  (`defaults export com.apple.dock`) FIRST, then `lsregister -f <Electron.app>`
  - `killall Dock`. Renaming the executable or calling `app.setName` in dev
    breaks signing and moves `userData` - don't retry that.
- **Electron dist symlinks.** A `pnpm install` from a sandboxed shell can
  extract `Electron.app` with every symlink materialised → `codesign`
  "bundle format is ambiguous" → postinstall fails. Fix: `rm -rf
node_modules/electron/dist`, re-extract the zip from
  `~/Library/Caches/electron/` with `ditto -x -k`. Sanity check after any
  electron reinstall: `find node_modules/electron/dist -type l | wc -l` must
  be non-zero. Electron 43's darwin zip ships with no `_CodeSignature` at all
  - stock `codesign --verify` fails even on a clean extraction; the script's
    full re-sign creates the seal. An identity change can trigger a keychain
    "Always Allow" prompt for `double0-desktop Safe Storage`.
- **Radix packages move together.** Two copies of
  `@radix-ui/react-dismissable-layer` (dialog vs menu pinning different
  patches) strand `body { pointer-events: none }` after a menu → modal dialog
  and freeze the whole window. Update dialog / context-menu / dropdown-menu /
  tooltip in one go and verify a single copy:
  `find node_modules -path "*react-dismissable-layer/package.json" -not -path "*/dist/*"`.
  Belt and braces: open dialogs from menu items via
  `onSelect={() => setTimeout(fn, 0)}`, never synchronously.
- **Monaco pins.** `monaco-editor` is an npm alias of
  `@codingame/monaco-vscode-editor-api@39.0.4` and `vscode` one of
  `@codingame/monaco-vscode-extension-api@39.0.4`; every `@codingame/monaco-vscode-*`
  must be that exact version (a second copy of the api package throws at
  load). No `monaco-languageclient` since 2026-11-12 - its latest pins
  @codingame 37: the client is `vscode-languageclient` subclassed in
  `lsp-manager.ts`, the services are started in `monaco.ts`.
  Workers are `?worker` imports (a
  `new URL()` worker gets data:-inlined and breaks);
  `editor.experimental.asyncTokenization` stays false (the TextMate state
  stack breaks under Vite chunking); `PROD_CSP` needs `'wasm-unsafe-eval'`.
  The standalone JSON language-features package overwrites
  the TextMate grammar with a legacy tokenizer in a registry race -
  `lib/monaco/monaco.ts` keeps `jsonDefaults.setModeConfiguration({ …, tokens: false })`;
  re-check whenever a `standalone-*-language-features` package is added or
  bumped. Suggest/hover widgets render into the shared body-level overflow
  host (the editor layer is positioned with a transform, which re-bases
  `position: fixed`). Editor text is LF-normalised everywhere. Open
  editors' URIs are backed by `EditorFileProvider`
  (`lib/monaco/editor-file-provider.ts`), never a bare
  `RegisteredFileSystemProvider`: on Windows VS Code's `dirname` of the
  drive folder `/c:` is `/c:`, so the stock one threw "file not found" for
  every file and no editor mounted (2026-10-28). VS Code's `isWindows`
  comes from `process.platform` wherever a Node `process` exists (vitest)
  and from the user agent only without one (the app's renderer), so its
  test fakes `process.platform` - a faked user agent passed on a Windows
  host only. The renderer vitest project inlines `@codingame/*` (they
  import `.css`).
  A host file's URI (`file://d0-host.<id>/…`) needs the
  `HostAwareUriIdentityService` override (`lib/monaco/host-uri-identity.ts`,
  `serviceOverrides` in monaco.ts): VS Code's `normalizePath` rebuilds a
  file URI from its UNC `fsPath`, and on a POSIX client the authority lands
  in the path (`file://d0-host.X/d0-host.X/home/…`) - every diagnostic for a
  host file was filed there (no squiggles) and the word highlighter's model
  reference threw "Unable to read file" on every focus (2026-10-31). Import
  VS Code classes in a test by their deep `vscode/vs/...` path - the
  `@codingame/monaco-vscode-api/services` barrel needs a real DOM.
- **"Secure storage is unavailable" / a token that stopped decrypting is
  almost never the app.** Run `security default-keychain` and
  `security list-keychains` first: a CI keychain (fastlane's
  `fastlane_tmp_keychain`) set as default makes every new keychain item land
  there and `safeStorage.isEncryptionAvailable()` false for the whole process.
  The fix is the user's (`security default-keychain -s ~/Library/Keychains/login.keychain-db`);
  never "fix" it in `integrations.ts`, which already reports such tokens as
  `tokenUnreadable` → "Reconnect your account".
- **PGlite.** A local instance (`pnpm dev`, or a package without the
  official-build flag) keeps its data in the `double0-desktop-dev` userData folder; the
  release uses `double0-desktop` (`app.getName()` = package name).
  `main/user-data.ts` moves the path at load, imported FIRST in `main/index.ts`
  (rule: `app-env.ts` › `resolveUserDataDir`; an explicit `--user-data-dir`
  wins). Decided 2026-09-16 so the installed app and `pnpm dev` run side by
  side - the single-instance lock lives in userData, and sharing the folder
  made the installed app quit silently with no window. One-time move for an
  existing dev install: quit dev, then
  `mv ~/Library/Application\ Support/double0-desktop ~/Library/Application\ Support/double0-desktop-dev`.
  PGlite is single-process: quit the app before `pnpm db:studio` (it opens
  the dev folder). Reset a broken dev DB by deleting
  `~/Library/Application Support/double0-desktop-dev/double0-db` with the
  app closed. Dev renderer localStorage lives in
  `…/double0-desktop-dev/Local Storage/leveldb` (snappy blocks - `strings`
  misses keys; scan with python over latin1/utf-16).
- **Product copy is OS-neutral** - double0 ships for Windows and Linux too, so
  no "macOS …" strings in the UI.
- **Never name third-party products as comparisons** in code comments,
  JSDoc, test names or docs ("GitKraken-style", "like VS Code", "Warp's …").
  Describe the behaviour. Functional references stay (the IDE launcher table,
  `monaco-vscode-*` package names, theme names, GitHub/GitLab). Grep
  case-insensitively before finishing.
- **Two sessions often work in this tree.** Another session's `git stash` /
  `stash apply` reverts your edits for a minute and later edits land on the
  reverted base - when files "changed on disk", grep for your own markers,
  check `git stash list` and `git reflog -3`, and recover only your files
  (`git checkout stash@{0} -- <files>` then unstage). Never `git apply` an
  insertion whose context (`});\n\ndescribe(`) repeats elsewhere - it lands
  twice. Before committing, `git diff` for doubled additions.

## Data: PGlite, collections, settings stores

- **Adding a DB column is FOUR edits** (or inserts fail silently):
  `src/main/db/schema.ts` → `pnpm db:generate --name <slug>` (non-interactive;
  the migration auto-applies on next launch via `db/migrate.ts`) →
  `lib/collections.ts` zod (nullable / optional / `.default()` so old rows and
  imports validate) → `src/main/db/row-schemas.ts` `z.strictObject` (unknown
  keys THROW → the optimistic row rolls back). The parity test fails until all
  four agree. Backfill data by appending SQL after a `--> statement-breakpoint`
  in the generated `migration.sql`; verify a migration in isolation with a
  scratch `.mjs` that imports `@electric-sql/pglite` from `node_modules` and
  replays the folder.
- **PGlite runs in a worker thread** (`db/db-worker.ts`, its own electron-vite
  entry, 2026-11-07): opened on main it blocked main 170-270 ms of every launch
  (synchronous NODEFS reads + wasm boot) while the renderer waited for main to
  serve its `app://` scripts - the move took ~140 ms off a realistic launch.
  `startDb` spawns it at module load once the single-instance lock is held.
  Main's drizzle is `drizzle-orm/pg-proxy` over messages (`db/worker-db.ts`):
  no `db.transaction()` (it throws; `no-transaction.test.ts` fails on one -
  transactional work goes into the worker, as the migrations do) and
  `db.execute()` returns the rows array. PGlite's error fields (`code`,
  `constraint`) reach `DrizzleQueryError.cause` only through `serializeError`
  (`db-worker-protocol.ts`); the worker passes drizzle's own type parsers
  (`db-worker-parsers.ts`, parity-tested - without them a raw `sql` timestamp
  turns into a Date). `db-worker*.ts` and `migrate.ts` never import Electron,
  and `db-worker-protocol.ts` imports no PGlite (main imports it). A dead
  worker rejects in-flight queries with `EDBWORKERGONE`; the next `getDb`
  starts a fresh one (3 per process). A worker loads from inside `app.asar`
  and PGlite's wasm from `app.asar.unpacked` (checked with a real archive on
  Electron 43).
- **One migration history, two schema files**: `src/main/db/schema.ts` and
  `pro/main/db/schema.ts`, generated together (`drizzle.config.ts`) into
  `src/main/db/migrations`. **Never rename a migration folder and never edit an
  applied migration**: the migrator records them by name, and a renamed one
  runs again from its first statement.
- **Adding a table** also means: a `TableDef` in core's `CORE_TABLES`
  (`db/row-schemas.ts`) or the extension's registered set
  (`MainExtension.db.tables` › `registerTables`), a settings-transfer export
  line (core's test lists core's tables, an extension's its own) and cascade
  handling - main's `db:delete` replays FK cascades and re-broadcasts set-null'd
  rows because renderer collections filter `db:change` by table (an
  extension's tables through `MainExtension.db.cascade`, a `DeleteCascade`); a
  new FK cascade without that leaves ghost rows until restart.
- **"Clicked X and nothing happened" on a create/update** = a collection zod
  cap threw synchronously (`Insert validation failed`, visible only as a
  renderer `pageerror`). Session labels are clamped to 64 in `launchSession`
  via `lib/session/label.ts`; suspect any uncapped external text (Jira
  summaries, task titles, terminal titles).
- **Session cleanup** (Settings → Sessions, store
  `lib/settings/session-cleanup-settings.ts`, key `double0-session-cleanup`,
  CARRIED): the hourly sweep in `workspace-host.tsx` archives by `updatedAt`
  and deletes by `agent_sessions.archivedAt`, both over the pure rules in
  `lib/session/auto-archive.ts`, skipping sessions busy in a live tab,
  (delete) the one on screen, and every session living in another window.
  The sweep runs in exactly ONE window: `lib/session/use-session-cleanup.ts`
  asks `session:sweepLease` and main grants it to the main window only
  (`window-ownership.ts` › `holdsSweepLease`); a project window never asks.
  Two full-chrome windows sweeping would both delete the same worktree
  (2026-10-03). `archivedAt` is MAIN's: `db/ipc.ts` stamps it
  from the status on every write (`db/archive-stamp.ts`, `coalesce` keeps the
  first stamp) and drops any client value - never set it in the renderer.
  An unattended delete never forces: a dirty worktree stays on disk, the
  branch always stays (`lib/session/auto-delete.ts`).
- `LOCAL_OWNER` (`00000000-0000-4000-8000-000000000000`) owns every row; there
  is no account. `session_layouts` is deliberately NOT a collection
  (per-drag writes would re-render the sidebar) - it has its own IPC.
- **Settings stores** follow one pattern: module store + localStorage
  `double0-*` key + `storage` fan-out to other windows +
  `SETTINGS_APPLIED_EVENT` re-decode (`lib/settings/settings-events.ts`) so
  JSON-editor/import changes apply live. Every new `double0-*` literal must be
  classified in `settings-transfer.test.ts` (CARRIED / MACHINE_LOCAL /
  NON_STORAGE) - a Pro key in `pro/renderer/settings-keys.json` instead, never
  named in core - and CARRIED keys must round-trip through export → import
  (a Pro setting travels as its own `settingsDocSections` entry);
  secrets (integration tokens, SSH keys) and per-machine memory (explorer tree
  state, last project/session, board source) stay out. `usePersistedState`
  writes the decoded default back on first mount, so changing a default does
  not reach existing installs - bump the key. Both theme stores stamp `v: 2`;
  an unstamped blob predates "auto" themes and migrates to `auto` on load.
- **Reset all settings** (Settings → General → RESET,
  `lib/settings/settings-reset.ts`) removes every CARRIED key and replays the
  cross-window signal in-window - a `storage` event per key (each module store
  re-reads and lands on its default) plus `SETTINGS_APPLIED_EVENT` - so a store
  that follows the pattern above is reset without being named.
  `SETTINGS_STORAGE_KEYS` there IS the CARRIED list; `settings-reset.test.ts`
  seeds every field non-default and asserts the result equals a wiped install,
  so a store the reset misses fails by name. Database rows, integration
  choices/tokens and machine-local memory are untouched. `confirmDialog` takes
  an optional `icon` (warning badge + glyph on the action - design
  `DialogShell`).
- **Text scales with the app font**: new text uses
  `text-[length:calc(Npx*var(--ui-font-scale,1))]` or a named size - a bare
  `text-[13px]` will not follow the setting. `--font-sans`/`--font-mono` live
  in a plain `@theme` block (not `@theme inline`) so utilities compile to
  `var()`; the Changes font applies to the diff body only. The shipped default
  is the OS UI font (globals.css `--font-sans` = the `system-sans` stack,
  nothing bundled - Inter is bundled only as an opt-in choice) at 14px
  (`APP_BASE_FONT_SIZE`, decided 2026-09-16): the design is authored at
  12px, so `initAppFont` always writes `--ui-font-scale` (14/12 by default) and
  the `, 1` fallback never applies in a running window. Author px values at the
  design size; the scale does the rest.
- **Off macOS, font choices are listed only where installed**
  (`lib/settings/font-availability.ts`, Windows 2026-10-28, Linux
  2026-10-29): a family with a `probe` shows in a picker only when a canvas
  measurement finds that font (the selected one always stays). SF Mono /
  Menlo / Monaco / JetBrains Mono fell through to Consolas on Windows and to
  DejaVu Sans Mono on Linux, so "switching fonts did nothing" - in every
  picker (terminal, editor, app, explorer, Changes share `FontSelect`).
  macOS keeps the original six, unprobed (a stock Mac reaches SF Mono only
  via `ui-monospace`, so its probe would hide it); the Windows and Linux
  families are `notOnMac`. Only Inter is bundled; a new local font gets a
  `localMono` entry.
- **Accent colour** is an injected `<style id="double0-accent-overrides">`
  (per-mode `--primary`/`--accent`/`--ring`/`--electric-*`), removed at the
  default green. The "Double0 Dark" presets deliberately do not follow it.
- **Project colors**: `projects.color` is
  nullable - null follows the accent (`projectIconStyle(null)` paints
  `var(--primary)`), a set one tints the project's folder in the Projects
  list and its avatar, and is the window's accent while the project is open
  (`setProjectAccent` over the stored accent, one `useProjectAccent` per
  window; off by Settings › Projects). Every avatar goes through
  `projectIconStyle` (ink by luminance), never a raw `background:
project.color` + `text-white`.
- **Logo / icon**: `components/logo.tsx` is a hand-authored SVG path, not
  text (JetBrains Mono isn't bundled). App/dock/notification PNGs are
  regenerated from the logo (`build/icon.png` 1024,
  `resources/icon.png` 512, artwork inset to ≈80% of the canvas), then
  `python3 scripts/derive-dev-icon.py` re-derives the red `*-dev.png` pair and
  `scripts/dev-app-icon.sh` is re-run.
- **Environment indicator** (`main/app-env.ts`, pure): `production` = a
  package built with `VITE_OFFICIAL_BUILD=1` (the release path only;
  `check-main-bundle.mjs` proves it landed); everything else - `pnpm dev`, a
  package someone built themselves, a fork's - is `local`. `main/app-icon.ts` binds it once - `APP_ICON_PATH` is the red
  `resources/icon-dev.png` for local and every runtime logo in main (dock +
  badge composite, Linux window icon, Win/Linux banners) reads it; the dev
  `Electron.app` bundle is stamped red unconditionally by `dev-app-icon.sh`.
  Every window title gets ` - DEV` in main (`createWindow` intercepts
  `page-title-updated` → `decorateWindowTitle`) for the app switcher and
  taskbar; the renderer owns titles (index.html's `<title>`, a torn-off
  window's `document.title`). Since the OS title bar went (2026-10-29, see
  _Window chrome_) the header shows a red DEV badge beside the logo
  (`DevBadge`, `components/title-bar.tsx`), fed by main's
  `--double0-env=local` `additionalArguments` through the preload's
  `windowChrome.isLocal` - the logo itself stays untouched. The same env picks the
  data folder (`double0-desktop-dev` for local, see _PGlite_). A packaged build never
  gets the red bundle icon from electron-builder; only the runtime dock icon
  follows the env.
  `DOUBLE0_DEMO=1` on an UNPACKAGED instance hides the tells - badge, title
  suffix, red runtime icon - for recorded footage
  (`SHOWN_ENV` / `resolveShownEnv`), and the macOS traffic lights with the
  header's room for them (`isDemoInstance` → `DEMO_INSTANCE`,
  `setWindowButtonVisibility(false)`, `DEMO_ARG` → preload `isDemo`): a
  screencast or screenshot of the page never captures the native buttons, so
  the footage would show an empty gap before the logo; everything else (userData, protocol
  scheme) stays on `APP_ENV`. A packaged build ignores it.
  A dev build also exposes `window.__double0` (`lib/demo-hooks.ts`) for the
  demo seeder: `importDocument` +
  `collectAppSettings` load its world without the native file dialog, and
  `terminalTexts` reads the pooled terminals' buffers for its identity scan
  (a terminal is a canvas - no DOM text).
- **Window chrome** (2026-10-29): no OS title bar on any platform -
  `main/window-chrome.ts` (pure) sets `titleBarStyle: 'hidden'` with the
  macOS traffic lights moved into the header before the logo
  (`trafficLightPosition`, centred on the header: `full` = h-14 app chrome,
  `compact` = h-9 torn-off windows), and on Windows / Linux the OS's own
  controls overlaid on the header's right end (`titleBarOverlay`, re-tinted
  from the `native-theme` IPC; its colours are asserted against globals.css'
  `--surface` / `--foreground-muted`). Every window's top edge is a
  `TitleBar` (`components/title-bar.tsx`): it drags the window, pads the
  controls' side (`lib/window-chrome.ts` › `titleBarInsets`; the left inset
  drops in macOS full screen, pushed as `window:fullScreen`; the right one
  reads `env(titlebar-area-*)`), and `[data-titlebar]` in globals.css makes
  its buttons / links / fields `no-drag` - a new control of another kind in a
  header needs `data-no-drag`, or it reads clicks as window drags. A new
  full-window screen (an error / empty state) needs a `TitleBar` too, or the
  window cannot be moved and the controls sit over its content.

## Terminal + PTY invariants

- **A start command is TYPED at the shell's first prompt**
  (`main/startup-typer.ts`, 2026-10-08), never run through `$SHELL -i -c`:
  an rc that wraps or replaces the shell (Kiro / Amazon Q / Fig re-run the
  `-c` string in their own pty, in a shell that never read the rc; a tmux
  auto-attach) lost it - the installed app (no `Q_TERM` from a Finder
  launch) said `command not found: claude-work` while `pnpm dev`,
  started from an already-wrapped terminal, worked. The shell spawns plain;
  `PtyHost` types once ready: just after the zsh integration's first `ps`
  mark, else after a quiet start (250 ms; 1.5 s when marks were expected
  but none came - Kiro's inner shell never reads our ZDOTDIR), 6 s cap. A
  POSIX shell gets the injected launch line from a per-tab 0600 script
  (`<agent dir>/double0-launch/<id>.sh`, path in `DOUBLE0_LAUNCH`, deletes
  itself as it runs) and only ` . "$DOUBLE0_LAUNCH"` is typed - the
  integration keeps that line out of the Inputs list and the history.
  **The line never shows** (2026-10-12; a new tab showed it until the agent
  covered it): the script's first output is the `6791;launch` mark, and
  `PtyHost` withholds the pty's output from the moment it types the line
  until that mark (`TypedEchoHold`, startup-typer.ts) - everything between is
  the line editor's echo and Enter's newline (plus a preexec hook's window
  title naming the line), dropped bar its mode switches; the prompt row is
  then erased (`\r` + EL2; a multi-row prompt keeps its upper rows). No mark
  within 1.5 s = shown after all. Captured in real ptys for zsh, bash, sh,
  dash, ksh and a Kiro-wrapped zsh. A zsh that read our integration is not
  typed into at all: its first precmd sources the script, and the same mark
  makes the host drop the typer (or the line would land in the agent).
  **Who runs the script is settled by a rename** (`claimLaunchScript`): the
  zsh precmd moves it to `<path>.sourced` and sources that, the host moves
  it to `<path>.typed` and only then types ` . "$DOUBLE0_LAUNCH.typed"` -
  one wins. Without it both ran: a line typed early (a slow rc: the quiet
  timer fires before the first prompt) waited in the tty's input while the
  precmd started the agent, which read it as its first prompt (2026-10-12,
  reproduced with a `sleep 3` rc). **The temp folder is shared by every
  build on the machine**: the zsh files are one half of a contract with the
  build's own host, so they live in a numbered folder
  (`ZSH_INTEGRATION_FOLDER`, `zsh-3`) - `pnpm dev` had overwritten the
  folder the installed app's shells read with files its older host did not
  expect. Bump the number when the files and the host change together.
  Other shells get the command itself typed. cmd.exe and PowerShell are
  never typed into (`windowsLaunch`): the command rides in
  `DOUBLE0_START_COMMAND` and runs from `/K %…%` / `-NoExit -Command
Invoke-Expression $env:…` - typed, its echo stayed on screen, no mark
  can end a hold there, and ConPTY's diff repaints rule out dropping the
  echo (2026-10-28). Test a launch
  change against the user's real rc in a python `pty.fork()` with a set
  window size (Kiro's wrapper panics on 0x0) and `Q_TERM` unset.
- **Nothing in the temp folder is written "once per run"** (2026-10-12):
  macOS sweeps temp files it has not seen used for ~3 days, so an app left
  open for days launched every new session against a hook settings file that
  was gone (`Error: Settings file not found: …/double0-claude-status-hooks.json`;
  a `pnpm dev` start rewrites the shared files and hides it). Every agent
  file writer (hook script, settings, status line, Codex hooks, OpenCode
  plugin, the shims, the zsh integration, `d0`, and the git askpass / ssh
  wrapper in `integrations.ts` - a swept `double0-git/ssh-hosting.sh` failed
  every push with `cannot exec`, 2026-10-19) goes through `keptFiles`
  (`main/kept-files.ts`): the path is trusted only while every file behind it
  exists, else written again at the next spawn. A new temp file a launch
  depends on gets the same wrapper, with its dependencies in `files`.
  A file builds write DIFFERENTLY (the Claude settings - with or without an
  extension's status line and agent tools - and the status line script) is
  named by its contents (`contentFileName`, launch-materialize.ts): every
  build trusts the file it wrote while it exists, so under one name a
  dev build beside the installed app took the status line out of the
  app's new tabs (2026-11-08). Read such a path off the spawn in a test.
- **A macOS shell is a login shell** (`-l`, `loginShellArgs` in
  launch-materialize.ts, 2026-11-15), as every macOS terminal starts one:
  Homebrew's `brew shellenv` usually lives in `~/.zprofile`, which only a
  login zsh reads, and an app opened from the Dock inherits launchd's bare
  PATH - a Commands dock `pnpm run dev` said `command not found: pnpm` in
  the installed app while `pnpm dev` (started from a set-up terminal) hid
  it. Linux shells stay plain (bash's `--rcfile` needs a non-login bash).
  Probe a PATH question with a python `pty.fork()` zsh under
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin` and the integration's ZDOTDIR.
- **zsh history**: macOS's `/etc/zshrc` runs before our `.zshrc` and sets
  `HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history` - the integration folder at that
  point. Our `.zshrc` re-points a HISTFILE under its own folder at the
  user's before their file runs (zsh reads history after the startup files);
  without it tabs had none of the user's history and wrote theirs to temp.
- **Every pty gets its environment from `main/terminal-env.ts`**
  (`applyTerminalEnv` over `terminalOverlay` - the overlay rides in the
  launch plan, launch-materialize.ts applies it; `ptyEnv` is the two
  composed, what the test pins: `TERM=xterm-256color`, `COLORTERM=truecolor`, `TERM_PROGRAM=double0` +
  version, a UTF-8 `LANG` when none is set), never bare `process.env`. The
  installed app launched from the Finder inherits 12 variables and no
  COLORTERM/TERM/LANG, so Claude Code fell back to the 16 ANSI colours
  (`\x1b[40m` bar, `\x1b[97m` text) and the light-theme restyle, which knows
  only truecolor, matched nothing - the black user bar (2026-09-16). `pnpm dev`
  never showed it because it inherits the editor terminal's COLORTERM (and
  `TERM_PROGRAM=vscode`, which the seam replaces too). Probe a CLI's palette
  under a given env with a python `pty.fork()` capture, not in the app.
- **PATH in a copied env goes through `main/env-path.ts`** (`envPath` /
  `setEnvPath`; `withDirOnPath` in terminal-env.ts), never `env.PATH = …`:
  Windows names it `Path` and `{ ...process.env }` is case-sensitive, so a
  `PATH` set on the copy is a SECOND variable and the child gets either one.
  Every Windows terminal got `PATH=<d0 folder>;` - node, git, everything "not
  recognized" (2026-10-28). Reading `process.env.PATH` itself is fine (Node
  folds case there); a copy does not.
- **`CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT=1` rides in the same env**: Claude
  Code's fullscreen renderer otherwise sends only the cells that changed since
  its last frame, and once the terminal has drifted from that model the
  fragments of earlier frames stay wherever the new frame is blank - stale `✻`
  glyphs in the gutter, a reply line interleaved with the text that stood there
  before (seen after switching sessions, 2026-09-16). It is the knob Claude
  Code documents for exactly this (fullscreen docs, "Stale or misplaced text";
  its default under Windows Terminal): every frame rewrites every cell and its
  spinners tick at ~2 fps. Only Claude Code reads it; a jiggle still forces
  the erase+repaint on a real resize.
- **Inputs list marks are OSC 6791, never 6790**:
  any 6790 verb arms marker mode, and zsh's integration marks (`ps` / `cmd` /
  `done`) must leave a plain shell on the fallback heuristics. zsh gets them
  through `ZDOTDIR` → `<tmp>/double0-shell-integration/zsh`, whose files
  source the user's own with THEIR ZDOTDIR in place and hand it back at the
  end of `.zshrc` (unset when they had none). bash, on Linux only (macOS's is
  3.2, unprobed), gets them from `bash --rcfile <tmp>/…/bash-1/bashrc`: it
  sources `~/.bashrc` (bash reads /etc/bash.bashrc itself), puts its precmd
  FIRST and an arm LAST in PROMPT_COMMAND (array-aware; joined with NEWLINES -
  a `;` join broke `PROMPT_COMMAND="history -a; $PROMPT_COMMAND"` with a syntax
  error at every prompt) and reads the line in a DEBUG trap, which skips
  function bodies (extdebug), `bind -x` keys (`READLINE_LINE`, set only while
  one runs - probed) and completion (`COMP_LINE`). A user's own DEBUG trap
  wins, and bash-preexec replaces ours (2026-10-29). Claude's
  `UserPromptSubmit` runs the `prompt` verb: `running` + `6791;prompt` in one
  write. Main splices `at;<seq>` tags behind marks; the xterm OSC handler
  makes markers of them, and the tags ride the replay ring. A line typed
  into anything else is read off the SCREEN at Enter, never from keystrokes
  (history recall, completion, unechoed passwords). Full-screen Claude has no
  xterm scrollback: a jump scrolls its NORMAL view (Ctrl+End, then PgUp one
  step at a time, reading the screen), never the Ctrl+O transcript (the user
  reads that as "opens the details"). While scrolled up its first message row
  is a pinned copy of the newest prompt above - identical to a prompt row,
  never counted; the input box's `❯ <draft>` isn't either (probed 2.1.278).
  A click on the pin jumps a whole answer in one frame, but only a pin that
  held still while the content moved (right after a click row 0 is the
  prompt's OWN row) and that names the prompt the Inputs list says comes
  next (while one tall message fills the view Claude pins an OLDER prompt);
  clicks alternate columns (two within 500 ms and a cell are a double-click
  that copies to the clipboard). The xterm holds its frame (local DECSET
  2026, never the pty) while the walk runs. Drive a change against the real
  CLI, not only the fake view: resume a synthetic session JSONL under a
  python pty + `pyte`. An INLINE
  Claude's prompt tag lands in the input box, five rows under the echo (the
  hook fires after the post-submit frame): the marker only anchors an upward
  search for `❯ <first line>`, and reach + flash use that echo row -
  flashing the marker lit up answer text (2026-09-22). The walk is Claude
  Code's ONLY (`canWalkAgentView`, keyed on the prompt's program): sent
  into OpenCode's TUI the pin click opens its Message Actions dialog and
  PgUp moves a couple of rows (1.17.20, 2026-10-03); Codex is unverified.
  Their prompts are listed, `on screen` while the first line shows anywhere
  (`promptOnScreen`), else `scrolled out` - never walked to.
- **Find and links** (2026-10-05): every pooled xterm loads the search
  addon, the web-links addon and an OSC 8 `linkHandler`. The find key
  (`terminal-find`, `group: 'terminal'`) is caught by the terminal's OWN
  custom key handler, never the workspace handler, so it opens the bar of the
  focused terminal (torn-off windows too) and never reaches the shell; open
  state is `lib/terminal/find.ts` (per ptyId, renderer memory), the bar
  `workspace/terminal-find-bar.tsx`, mounted by `TerminalView` over the xterm
  container. The addon wants opaque `#RRGGBB`: highlights are the accent
  pre-blended over the terminal background (`findDecorations`). Links open on
  ⌘-click / Ctrl-click only and only http(s) (`lib/terminal/links.ts`): a
  loopback URL in a browser tab of the terminal's workspace (`openUrl` on
  the file-link context), anything else through main's
  window-open handler; ⇧ swaps the two - never ⌥, which xterm reads as
  "move the cursor here" and types arrows into the shell. The find key is
  ⌘F on macOS and Ctrl+Shift+F elsewhere (Ctrl+F is readline's); the hover hint is a DOM node with xterm's
  `xterm-hover` class inside `term.element`. File paths are a third link
  source (`lib/terminal/file-links.ts`, an `ILinkProvider` per pooled
  terminal): candidates are resolved against the shell's current folder
  (the zsh integration's `6791;cwd;<base64>` mark at each prompt whose folder
  changed - `setTerminalCwd`), else the cwd the showing `TerminalView`
  registers (`setFileLinkContext`, with its workspace's `openFile` - so a
  click opens in that view's window), and linked only when a cached
  `fs:readDir` of the folder lists the file. The provider reads the LOGICAL
  line (soft-wrapped rows joined, `logicalLine`) and maps text indices to
  cells, so wide characters and wrapped paths keep the right click range. A position travels through
  `lib/workspace/editor-reveal.ts` (request before `openFile`; the editor
  takes it when ready, or at once while open). POSIX paths only. Never name a CSS class or other
  literal `double0-…` - `settings-transfer.test.ts` reads every such string as
  a storage key.
- **Clipboard keys off macOS** (Windows 2026-10-28, Linux 2026-10-29): xterm
  turns Ctrl+V into ^V and cancels the keydown, so nothing pasted on Windows.
  The pool's key handler returns false WITHOUT preventDefault for a paste key
  (`lib/terminal/clipboard-keys.ts`), so Chromium fires paste on xterm's
  textarea and xterm handles it; a copy key is written by the pool itself -
  Chromium binds nothing to Ctrl+Shift+C. Windows: Ctrl+V / Ctrl+Shift+V /
  Ctrl+Shift+C / Ctrl+C-over-a-selection. Linux: the Shift forms only - Ctrl+V
  is readline's quoted-insert and Ctrl+C over a selection must stay the
  interrupt.
  A browser paste carries text only, and Claude Code reads an image off the
  clipboard itself on its image-paste key (Alt+V on Windows, Ctrl+V
  elsewhere - read off 2.1.312): so on Windows a paste whose clipboard has
  an image and no `text/plain` sends `ESC v` to the pty instead
  (`terminalPasteOverride`, `installPasteOverride` in pool.ts) - an image
  pasted with Ctrl+V did nothing before (2026-10-29).
- **Files dropped on a terminal type their paths** (`lib/terminal/file-drop.ts`,
  2026-11-04): explorer rows drag out with `EXPLORER_DRAG_MIME` (`{ hostId,
paths }`) + `text/plain`, OS files come through `files.pathOf`. The text is
  absolute, shell-quoted (backslashes on POSIX - a host's shell always - double
  quotes on Windows), space-joined with one trailing space, sent with
  `term.paste` (bracketed, so an agent reads a paste). A host's terminal takes
  only that host's explorer paths, never OS files (this computer's paths);
  a local one never takes a host's.
- **⌘⌫ / ⌘← / ⌘→ on macOS** (`lib/terminal/line-edit-keys.ts`, 2026-11-02)
  send Ctrl+U / Ctrl+A / Ctrl+E (the common Mac terminal defaults): xterm
  sends one DEL for ⌘⌫ and nothing for ⌘Arrow. Bare ⌘ only - ⇧⌘Arrow is
  the focus walk. ⌥← / ⌥→ / ⌥⌫ send `ESC b` / `ESC f` / `ESC DEL` (bare ⌥
  only, never mid-composition, on every screen): xterm 6 sends `ESC [1;3D`,
  which a default zsh / bash keymap does not bind - the prompt printed `;3D`
  (2026-11-19). A vim / tmux `M-Left` binding sees `ESC b` (accepted).
  Off macOS nothing is mapped (Ctrl+U/A/E, Home/End exist).
- **A tab close ends its foreground program for sure** (`main/session-reaper.ts`,
  `PtyHost.kill`, 2026-11-05): the terminal's foreground process group is read
  BEFORE the SIGHUP (macOS clears `tpgid` and the `+` once the pty hangs up;
  the group id stays), then 3 s later the shell gets SIGKILL if it ignored the
  hangup and the group SIGTERM, 2 s after that SIGKILL - each only while the
  group is still the closed shell's (Linux: a member's session id; pids wrap
  fast on a 32768 host). Background jobs (`… &`) are groups of their own and
  survive, as anywhere; a foreground `nohup` without `&` does not. macOS
  `pgrep` has no `-s`. A HUP-ignoring fake agent outlived 14 closed tabs.
- **The pty package is patched** (`patches/@homebridge__node-pty-prebuilt-multiarch@*.patch`,
  `pnpm.patchedDependencies`, 2026-11-12): on macOS a child inherits its
  parent's task exception ports across `posix_spawn` and `exec`, and the
  app's crash handler holds them, so every program run in a terminal crashed
  into the app's crash handler (a user's SwiftUI app was reported as the
  app's crash). The spawn now passes `posix_spawnattr_setexceptionports_np`
  with `EXC_MASK_ALL | EXC_MASK_CRASH | EXC_MASK_CORPSE_NOTIFY` - `EXC_MASK_ALL`
  alone leaves CRASH out and changes nothing (probed: an inherited shell holds
  0x2c00 = CRASH | RESOURCE | CORPSE_NOTIFY). It applies only when the package
  compiles from source; `check-app-asar.mjs` fails a macOS package whose
  `pty.node` lacks the call (a prebuilt for our ABI would skip the patch
  silently). Bumping the package means re-making the patch. Probe a build
  with a tiny C program that prints `task_get_exception_ports` for
  `EXC_MASK_ALL | EXC_MASK_CRASH | EXC_MASK_CORPSE_NOTIFY`, spawned through it.
- **The WebGL addon is patched** (`patches/@xterm__addon-webgl@*.patch`,
  2026-11-12): its glyph atlas sets `ctx.font` to
  `` `${fontStyle} ${fontWeight} ${size}px ${family}` `` with an empty style
  for upright text, and Chromium 156 (Electron 45) rejects a `font` value with
  leading whitespace, keeping `10px sans-serif` - every terminal drew tiny
  glyphs spread over full-size cells. The patch drops the space;
  `lib/terminal/webgl-atlas-font.test.ts` fails if an addon bump loses it.
  A canvas `font` that "does nothing" in a new Chromium: read `ctx.font` back.
- **Two terminal engines** (Settings › Terminal › Renderer): xterm.js
  or the Ghostty engine (`ghostty-web`, pinned EXACTLY - the adapter reads its
  internals). `lib/terminal/engine.ts` picks per window at boot (main.tsx
  awaits the wasm; a change applies on reload); `GhosttyXterm`
  (`lib/terminal/ghostty/ghostty-xterm.ts`) is cast to xterm's `Terminal` in
  the pool, so everything past `pool.ts` sees one API. A new xterm member a
  consumer starts using must exist on the adapter too, or the Ghostty engine
  throws there - typecheck will not tell you (the cast). Decorations are DOM
  boxes over its canvas (`ghostty/decorations.ts`), ON the text - keep any
  fill translucent; a mouse press it reports is never stopped (the view
  claims the terminal on `mousedown`), only the engine's selection is.
  A browser paste is the adapter's (`handlePaste`), never the engine's: an
  image-only clipboard must still paste the EMPTY bracketed text as xterm
  does - Claude Code reads the image off the clipboard on it - and the
  engine dropped every paste without text (2026-11-09).
- Terminals live in a module pool (`lib/terminal/pool.ts`) keyed by a stable
  per-tab `ptyId`; `TerminalView` never disposes on unmount - only the close
  path calls `disposePooledTerminal`. Inactive tabs are `display:none`. All
  terminal IPC is `ipcMain.on` on one FIFO (create/input/resize/dispose) so
  StrictMode's mount→cleanup→mount can't dispose the survivor.
- **Pointer-events discipline**: the geometry layer sits above the terminals,
  so every ancestor wrapping `LayoutGeometry` must be `pointer-events-none`;
  only strips and resize handles re-enable. Miss one and terminal clicks stop
  focusing xterm.
- **Never place a canvas with a fractional `translate()`** - the compositor
  resamples it and xterm/Monaco blur. `lib/workspace/use-pane-rects.ts` snaps
  rect edges and the layers use `left`/`top`.
- **Re-attaching a fresh xterm to a live pty** (evict/revisit, reload,
  tear-off): every fresh attach requests replay → main `adopt()` replays the
  ring + `replaySize` + a DECSET preamble from `TerminalModeTracker`
  (`main/terminal-modes.ts`: alt screen, bracketed paste, mouse, focus
  reporting - lost otherwise; the hollow Claude cursor is the tell) and
  jiggles the pty rows−1→restore so the TUI repaints. Rules that took five
  rounds: never resize an already laid-out xterm to `replaySize`;
  `reconcileTerminalGrid` (pool) is the checked xterm↔pty grid invariant on
  every reveal/focus/replay and jiggles when the grid the replay was parsed
  on differs - a refit that MOVED the grid is pushed to the pty at once, never
  asked about (the size query raced the reveal's own push and read as a
  divergence: three SIGWINCHes per tab switch, 2026-11-07); a 0×0 slot waits
  one rAF and fits before `create`;
  `FIT_SETTLE_MS` (150 ms) debounces divider drags so one SIGWINCH lands, not
  one per frame - the first resize after a quiet spell refits at once (panel
  toggles never wait) and a plain shell's xterm reflows live during the drag
  (only the PTY waits). A full-screen TUI is resized for real all through the
  drag, ONE step in flight at a time (`resizeTui` / `heldResize` in
  terminal-view.tsx): each step lays a copy of the current frame over the
  terminal (`lib/terminal/frame-snapshot.ts` - copied inside xterm's
  `onRender`, the WebGL canvas keeps no frame once shown), refits and
  SIGWINCHes under a frame hold (`lib/terminal/frame-hold.ts`), and once the
  repaint lands lifts the hold and CUTS the copy away inside the `onRender`
  that draws the repaint - so the old screen clipped / padded to the new size
  never shows (diff rows' backgrounds jumped). Never crossfade it: two
  layouts of the same text faded together read as doubled, chunky text (the
  90 ms fade did, 2026-11-07). The resize waits for its own hold write to
  parse before the SIGWINCH, so `awaitRepaint` hears the PROGRAM's output,
  not ours. A full-screen TUI's old frame is moved onto the pane's new bottom
  edge in the ResizeObserver callback itself, before that frame paints
  (`anchorTuiFrame`: agents draw from the bottom, and a dock opening under
  Claude clipped its input box away until the repaint); the copy is clipped
  to the terminal's box, opaque in its colour, and every grid change clears
  the shift (`term.onResize`). The pane rects of a BODY resize (a dock or
  the explorer toggled, the window) are measured and flushSync-rendered
  inside use-pane-rects' observer callback - the terminals move in the frame
  the layout changed, not two frames later; slot-only changes (a divider
  drag) wait one frame, rendered inside it. Verify frame by frame with a CDP
  screencast of an isolated instance (`Page.startScreencast`), never by eye. Without a copy (no canvas) the old screen at the new size is drawn
  first and held one frame later - a hold set before the refit's render keeps
  the resized canvas blank. Frames meanwhile only mark the size dirty. Never
  start a step per pointer frame - the holds would overlap and freeze the
  screen for the whole drag - and start the next step
  only after the lift is parsed AND drawn. Refit from a task, never inside a
  rAF / ResizeObserver callback: a refit resizes (clears) xterm's canvas and
  xterm redraws on its next frame, so from inside a frame the browser paints
  the cleared canvas first - a blink per refit. The mount / create path never
  holds: its PTY resize must precede `create`. Diagnose with `ps -axo pid,tty,command | grep '[c]laude'` →
  `stty -f /dev/ttysNNN size` (pty side) vs the xterm; writing text to
  `/dev/ttysNNN` injects rows into that tab. Column-80 garbage = grid
  divergence; scattered repaints + raw paste = mode loss.
- **The Monaco warmup waits for a pause in input** (`lib/run-when-input-idle.ts`,
  editor-layer.tsx, 2026-11-07): it is one ~400 ms task, and started by an
  idle callback alone it landed on whatever the user did next - a dock
  opened during it froze. Keys, pointer, wheel and window resizes all count
  as the user being busy; the 10 s idle timeout still bounds it.
- **The adopt replay is a round trip** (`terminal.ts` › `adopt`): the
  snapshot (ring + preamble, at the live grid) comes back from the backend
  while chunks may still arrive for the old route - they are already inside
  the snapshot, so a record flagged `adopting` drops them; everything after
  the reply is new. Over one ordered socket that is exact, and the daemon
  handles every frame of a connection in order, casts included (a `resize`
  sent right behind a `spawn` call must find the pty). A `Routed` record
  with `target: null` is a terminal found live in the daemon that no window
  owns yet; `terminal:sessionCommandIds` lists such command shells so the
  Commands dock re-adopts them after a restart.
- **After sleep**: a black terminal = WebGL context loss (three-phase resume
  in `redrawAllTerminals`: detach + `refresh()` at once, re-attach WebGL at
  500 ms, `clearTextureAtlas` at 3 s); white with a cursor = blank glyph
  atlas (phase three). Never probe context loss via `canvas.getContext` - it
  creates one.
- Claude Code runs on the alternate screen with mouse capture: no scrollbar
  in that tab is correct. It paints hardcoded truecolor SGRs, so
  `lib/terminal/restyle.ts` rewrites the byte stream when its palette does not
  match the terminal tone (recapture with `scripts/probe-claude-theme.py`, if a CLI update
  changes it).
- **Claude Code picks light or dark ONCE** (theme "auto"): `OSC 11 ; ?` + DA1
  at startup, then only on a DECSET-2031 push (`CSI ? 997 ; 1|2 n`), which
  xterm never sends - an app flip left it painting the old tone (pale diffs,
  a white user bar on a dark theme, 2026-09-19). pool.ts `reportTone` →
  `terminal:setTone` → main pushes to every pty whose tracker saw `?2031h`
  (never a plain shell: the push would be typed at the prompt) and again on
  every adopt. An unanswered query (an eager pty, spawned before its tab
  listens) leaves CC on its dark fallback and deaf to pushes until answered:
  the adopt replay must keep the program's queries so the fresh xterm answers
  it late (accepted; a stale answer is ignored, never typed). Never strip
  queries from the replay. Probe: `scripts/probe-claude-theme.py <scenario>`.
- Baked cells don't recolour on a theme flip -
  `repaintTuisOnToneFlip` jiggles every pty (80 ms apart: Node only emits
  `resize` when the size actually changed). Self-induced redraws
  (reveal/focus/resize/blur) go through `suppressTerminalActivity` so they
  never read as agent activity.
- "Dotted lines when resizing" was the user's zsh prompt theme reflowing, not
  a renderer bug - when an artifact appears only with the real shell, suspect
  the prompt first and verify over CDP.

## Session status, activity and notifications

- **Definitions are locked**: `needs-input` = the agent is blocked on you
  (permission prompt / question); a finished turn is `idle`, or `finished`
  when it stopped while the session was not on screen in a focused window
  (static info-blue dot, cleared by looking, never on the dock badge). Status
  is never guessed from "is a process alive".
- **Marker grammar**: agent adapters (`AGENT_ADAPTERS` in `main/launch-plan.ts`)
  inject `--settings` hooks that write `ESC ] 6790 ; <verb>[;<base64>] BEL`
  into the pty. Verbs: `ready` (SessionStart startup|resume - arms marker
  mode, quiet idle), `running` (UserPromptSubmit / PostToolUse heal),
  `needs-input` (Notification + PermissionRequest + ExitPlanMode, with the
  message), `question`/`question-done` (AskUserQuestion), `tool-start`/`tool-done`
  (every tool, name + headline arg → the row's second line via
  `resolveSessionLine`), `finished` (Stop; StopFailure, which fires INSTEAD of
  Stop when a turn dies on an API error - verified on 2.1.312, unmapped it left
  the session "working"; and SessionStart `clear` - NOT
  `compact`, which fires mid-turn), `ended` (SessionEnd). No hook reports an
  interrupt (Stop does not fire on one): Esc / Ctrl+C typed into a working
  or waiting marker-driven tab settles it idle quietly, in main
  (`TerminalModeTracker.noteInput`) and the renderer
  (`subscribeTerminalInterruptKey`) - a prompt cancelled before its first
  reply read "Working…" for good (2026-09-23); a false stop heals on the next
  marker. Hook script rules:
  always `exit 0` (a non-zero PreToolUse blocks the tool), never stdout
  (UserPromptSubmit stdout is injected into the conversation), never `echo`
  (macOS `/bin/sh` is xpg_echo), write to `"${DOUBLE0_TTY}"` captured by the
  launch shell - hook processes have no controlling tty, so `/dev/tty` fails
  silently. A running `claude` keeps its startup hook snapshot: after changing
  hooks, restart the CLI, not just the app. Every marker goes through the
  script's `emit`, never a bare `> "$out"`: once a tab closed, `open()` on its
  hung-up pty device blocks for good, and the hook (and an agent waiting on
  it) hung for days (2026-11-05). `emit` waits on a plain `sleep` started
  before the writer, which the writer kills once its write lands - never a
  trapped watchdog subshell, which raced on every shell and orphaned a sleep
  holding the hook's stdout.
- **Two modes per pty**: marker-driven (events only - markers, a commit
  keystroke while needs-input, shell exit; seeded from `terminal:markerDriven`
  and the first marker) vs fallback heuristics for plain shells and agents
  without an adapter (output → active, standalone BEL → sticky needs-input
  until Enter/y/n/Esc, 8 s quiet → idle). A fallback stop is the 'finished'
  mark + alert only when a commit key went into one of the session's
  terminals since the last stop (`solicited`, 2026-11-02); output nobody
  asked for (a dev server's logs, a watcher) settles idle quietly - it
  alerted "Finished - waiting for your reply" after every burst. Closing a tab re-derives the session
  from the remaining tabs (`recheckSessionStatus`); a pty this renderer has
  never heard from is unknown, never idle.
- **A start command the adapter cannot read** - a shell alias
  (`claude-work`), a function, a wrapper script, a compound command - runs
  with the `claude` PATH shim (`main/claude-shim.ts`, written to
  `<tmpdir>/double0-claude-shim/claude` - on Linux, whose `/tmp` is shared,
  under a 0700 `/tmp/double0-<uid>/` checked for owner and mode before any
  write, `private-tmp.ts`; the hook files and the OpenCode plugin too)
  EXPORTED first on PATH plus the same
  `DOUBLE0_*` env a recognised launch gets: a `claude` the wrapper reaches by
  NAME execs the real binary with `--settings <hooks>` and the tab's
  conversation pinned against the config dir the wrapper chose
  (`CLAUDE_CONFIG_DIR`); `-p`, `--version`/`--help` and every subcommand in
  `claude --help` pass through (re-check the list on a CLI update), an
  absolute-path wrapper bypasses it (fallback, as before). Only a POSIX
  launch shell gets it (`launchesPosixShell`): under fish/csh/nu the
  `export …; unset …` line would not parse and a setup command that ran
  verbatim before would not run at all. The
  pin + record env are `unset` after the command - the tab's shell lives on
  after it, and a later hand-typed `claude` would resume the tab's
  conversation. The `unset` follows the command on a NEW LINE, never `;`: a
  command ending in a `# comment` would swallow it. Main
  reports such a pty as marker-driven from its STREAM
  (`TerminalModeTracker.markerDriven`: any 6790 verb arms it, `ended` retires
  it), never from the launch flag alone. Why it matters: an idle Claude Code
  is never quiet - its status line, notices and the 60 s idle bell repaint
  the whole screen every 30-60 s (3-11 KB bursts at +28 s / +124 s / +182 s
  after the last Stop, measured 2026-09-19), so a hookless Claude cycled
  running → finished (+ alert) → click → running through the fallback
  heuristics, and its idle bell read as needs-input.
- **Every shell carries the shims, hooks only** (2026-11-02): `materialize`
  puts the shim folder first on PATH of every non-Windows spawn, a start
  command or not, with `shellAgentEnv` (hooks file, capture file, Codex hooks,
  OpenCode inline config unless the user has one - never a pin or a record),
  so a `claude` / `codex` / `opencode` typed into a plain Terminal session
  or a "+" tab reports like a template launch (it read "Working…" over an
  idle Claude and its idle bell as needs-input). Our zsh / bash rc moves
  `DOUBLE0_SHIM_DIR` back in front after the user's files (an rc prepending
  `~/bin` with its own `claude` won). The shims set `DOUBLE0_TTY` from their
  stdin when unset - no launch line exports it there. The `claude` shim
  passes an argv already naming our hooks file through untouched (a plain
  `claude` start command reaches it too now) but still sets the owner.
  Linux runs the same shims under dash (checked in debian:12-slim). Windows
  has no shims: a plain cmd.exe / PowerShell tab starts with
  `DOUBLE0_SHELL_SETUP` on its own command line (`windowsShellSetup`) - a
  doskey macro calling `double0-claude.cmd` (CRLF; a `claude.cmd` on PATH
  would recurse and ask "Terminate batch job?") or a global `claude`
  function - plus the hooks file, capture file and marker folder; Claude only
  (Codex and OpenCode get no Windows hooks from a start command either).
  The function ran under a real pwsh; the batch helper never ran. Not
  covered: a Kiro-wrapped zsh (its inner shell never reads our rc, so the
  rc's `~/bin` stays ahead - test with `Q_TERM` set to skip the wrap), a
  wrapper that execs the binary by absolute path.
- **Windows agent launch** (`windowsAgentLaunch`, launch-plan.ts; 2026-10-28):
  a plain `claude` start command gets `--settings` with the marker hooks (and
  an extension's status line with its `DOUBLE0_USAGE_FILE`, when there is
  one), `DOUBLE0_MARKER_DIR` and (a uuid tab) `DOUBLE0_SESSION_FILE` in the
  pty env - no wrappers, no resume pin. Claude Code runs the scripts under
  Git Bash (PowerShell when there is none, which can't run the `.sh` -
  `gitBashPath` skips the injection then), so script paths are
  forward-slashed. A ConPTY has no device for markers: the hook writes each
  invocation's markers to `<agent dir>/double0-markers/<id>/<ns>-<pid>.m`
  (`.tmp` + rename) and `PtyHost` drains the folder every 150 ms into the
  output stream, only at `modes.atGround` and only well-formed 6790/6791 OSCs
  (`marker-inbox.ts`) - so status, Inputs, the screen copy and the CLI chat
  work unchanged (verified with Claude Code 2.1.312's `-p`). A drain claims
  each file by renaming it before reading (a file a scanner holds failed its
  unlink and was read twice). The folder is emptied in `PtyHost.spawn`
  (a NEW shell), never in the launch: a restart that re-adopts a daemon
  terminal must keep its undrained markers. The session record holds the
  unescaped `C:\…` transcript path and no pid (msys `ps` sees a native
  Claude as pid 1). node-pty's Windows `process` is the spawned shell's
  name forever, so `PtyHost.foregroundBusy` (now async) asks a long-lived
  PowerShell for the shell's children there (`win-children.ts`, 1 s cache,
  `conhost.exe` and children older than the shell ignored; a cold start
  takes ~1 s) - so the daemon answers `foregroundBusy` BESIDE its ordered
  frame chain (keystrokes queued behind the probe otherwise) and the quit
  confirm's busy count gets 4 s on Windows. A test host passes
  `shellBusy: null`. Typing into a ConPTY (bracketed paste, the plan
  dialog's keys) is unverified.
- **Background subagents fire the parent's hooks** (same process, same pty;
  their stdin carries `agent_id` + `agent_type`, verified on 2.1.278). The
  main agent's Stop fires while a background subagent still works
  (`background_tasks` lists it as `"type":"subagent","status":"running"`) and
  the hand-back re-invokes it as a fresh UserPromptSubmit/Stop, so the hook
  script emits no `finished` for that Stop (only a running SUBAGENT counts -
  a background shell never re-invokes anything and would pin the session
  active; matched as the adjacent `type`/`status` pair, never bracket-scoped:
  a `]` in the free-text `description` broke that) and tags a subagent's
  `tool-start`/`tool-done` with a third payload line (its agent type, read
  only from the envelope before `"tool_input"` - an MCP tool can take an
  `agent_id` parameter); the renderer never lets a tagged marker lift
  needs-input. `PermissionRequest` does not fire for a tool auto-approved
  without a dialog (auto mode); `idle_prompt` fires 60 s after the last Stop
  with a raw BEL 2 s later.
- Per-tab busy state (`lib/terminal/busy.ts`, reactive) drives close warnings
  (`components/busy-tabs-dialog.tsx`), the live row band and the tab's status
  dot (`workspace/tab-status-dot.tsx`, after the label in both tab lists - the
  close slot belongs to an editor's unsaved dot; no dot while idle/unknown);
  the band and the status dot share a 2.4 s cycle - keep them equal. Every
  close path goes through the workspace-context helpers, never
  `dispatch({type:'closeTab'})`; project deletion goes through
  `confirmProjectDeletion`.
- **The live dots and bands cost GPU** (measured 2026-11-05 on the demo world:
  ~23 running animations kept the GPU process at ~31% of a core and ~28
  style recalcs/s; stilled, ~1% and 0). Settings › General › "Animate live
  status" (`lib/settings/live-motion-settings.ts`, `data-live-motion` on
  <html>: `always` / `change` "Reduced", the DEFAULT (decided
  2026-11-05) = 3 pulses on a change, then still / `off`). Never leave any
  live element animating in "Reduced": one endless animation keeps the whole
  window redrawing - waiting sessions alone breathing still cost 39% vs 44%
  (measured). "Reduced" restarts on working → waiting because needs-input runs on `*-wait`
  copies of the keyframes, picked by `.status-dot-live.bg-warning` and
  `.live-band-needs-input` - a needs-input dot must keep `bg-warning`, and the
  renames stay inside `prefers-reduced-motion: no-preference` (they outrank
  the reduced-motion rules). A new animated live element joins all three
  modes in globals.css.
- **Tab state is per-renderer memory; main holds the durable copy.** A window
  that starts observing mid-turn (a reload - the dev window full-reloads
  while other sessions edit renderer files - or a tear-off) has seen no
  markers, and an agent parked on a background subagent sends none until it
  reports back: the tab sat unwashed with no dot while it worked (2026-09-19).
  Main reads the same verbs into `TerminalModeTracker.agentStatus`
  (`running | needs-input | idle`; a subagent-tagged tool never lifts a wait;
  markers are collected up to 8 KB so the tag survives long non-ASCII args);
  `observeSessionStatus` asks `terminal:agentStatus` and `seedTerminalBusy`
  fills ONLY gaps (a pty with marker evidence keeps it; a fallback guess made
  before main answered is replaced). Main never learns the renderer's
  commit-key lift, so a wait answered just before a reload shows amber until
  the approved tool reports back.
- **An adopt replay never moves a status** (2026-11-02): the ring carries
  old 6790 markers, so the preload flags the replay chunk
  (`onActivity(…, { replay: true })`) and the observer skips it and re-asks
  main (`seedFromMain`). Read as live, a reload / tear-off / host reconnect
  replayed `running` … `finished` and an off-screen session raised
  "Finished - waiting for your reply" for a long-ended turn.
- **A session with no mounted view is watched through EVERY shell of its last
  layout** (`unmountedSessionPtyIds`; evicted, else persisted, else
  `conversation:<sid>` alone), never the conversation shell only: an agent in
  a second tab sent that shell no marker, the fallback quiet timer settled the
  working session idle, and a green tab dot sat under a gray "Finished" row
  (2026-10-29). The `agentStatus` seed also lifts a row that reads
  idle / finished back to `active` / `needs-input` (quietly) when the agent
  tabs say so; a row already working or waiting stays with the markers.
- **Alerts are the extension's** (2026-11-08): core derives every status and
  hands each change to the `alerts` slot (`lib/session/status-alerts.ts`).
  Windows are `backgroundThrottling: false` so timers fire minimised. Dock badge
  (`main/badge-state.ts`, core): green while any session is active, amber
  while any needs input, from a main-side `GROUP BY status`.
- Probe real CLI behaviour with `scripts/probe-claude-hooks.py` (run it under
  a trusted repo dir - a fresh folder hits the trust dialog; pass
  `--permission-mode default` to see prompts; send prompt text and `\r` as
  separate writes), `probe-codex-hooks.py` and `probe-opencode-hooks.py`
  (one prompt each; the OpenCode one takes a session id to resume for free).
- **Every agent CLI gets the same 6790 grammar; only the injection differs**
  (2026-10-03). A plain `claude` is the
  one adapter rewrite; every other start command goes through
  `wrapperLaunch`, which exports every agent's env and puts the three PATH
  shims first (`claude-shim.ts`). **OpenCode**: a generated plugin
  (`main/opencode-status-plugin.ts`, run under a real `node` in its test)
  loaded through `OPENCODE_CONFIG_CONTENT={"plugin":["file://…"]}` - exported
  only when the user has none of their own; its event → verb table is in
  that file, verified live on 1.17.20 and again on 1.19.5 (2026-11-12, plugin + `-s` resume) - the permission flow too
  (`permission.bash: ask`): `tool.execute.before` fires BEFORE
  `permission.asked`, the request carries `permission` + `patterns` and no
  title, the reply names it by `requestID` (not `permissionID` - the first
  version never lifted a wait; `permission.updated` does not exist); a
  child session (the task tool) tags its tools and never opens/closes the
  turn; `permission.replied` (once / always / reject) and `question.replied`
  emit `question-done` (lifts the wait without opening a new turn), a
  rejection ends in `session.idle` → `finished`. **Only the top-level agent
  of a tab reports** (`DOUBLE0_STATUS_OWNER`, `claude-status-hooks.ts`): an
  agent's tool shell inherits the whole launch env, so a `claude` / `codex`
  / `opencode` it runs by name reached the shims or the plugin again and
  wrote into the PARENT tab's pty. Each shim exports the variable as it
  injects (the plugin sets `process.env`, inherited by OpenCode's bash tool
  - verified) and every injection point checks it FIRST: set → the plain
    binary, no hooks, no pin, no status line capture, no marker, no record. Never
    put it on the launch line (the top-level agent must see it unset); the
    plain `claude` adapter line exports no shim / plugin env and is unchanged.
    Continuity is `opencode -s <id>` through the `opencode` shim,
    the id recorded by the plugin in `<userData>/opencode-sessions/<tab>`;
    a stale id EXITS OpenCode ("Session not found"), so the shim pins only
    after `sqlite3` finds it in `opencode.db`. **Codex**: its hook protocol is
    Claude's, so the SAME hook script runs (`DOUBLE0_AGENT=codex` for the two
    agent-specific bits); the `codex` shim prepends one `-c hooks.<Event>=…`
    per line of `<tmp>/double0-codex-hooks.conf` (`main/codex-status-hooks.ts`)
    for interactive launches - Codex MERGES hook sources, the user's own stay.
    Codex TRUSTS a non-managed hook only after the user reviews it once in
    `/hooks` (ours are the "Session flags" source); until then no marker, the
    fallback heuristics, as before. Never inject
    `--dangerously-bypass-hook-trust` (it unlocks a repo's own unreviewed
    hooks). Not yet verified against a logged-in Codex.
    **Gemini CLI** rejects a system settings override whose folder is not
    root-owned and **cursor-agent** reads hooks only from `~/.cursor` /
    `<project>/.cursor` - both stay on the fallback (verified 2026-10-03).
    Main claims a tab marker-driven only once its STREAM shows a marker for
    every CLI but the plain `claude` adapter - a launch whose hooks never run
    must keep the fallback, not freeze on idle. The Inputs list files a prompt
    under the program its mark names (`programFromHookJson`; Claude's payload
    is unchanged, `claude`).

## Previews

- **`d0-preview://<token>/<path>`** serves workspace files to previews,
  registered on the browser partition only; a token is one folder and the
  handler confines paths to it (`browser/preview.ts`, realpath-checked,
  dotfiles refused). Never `file://`. Tokens persist in
  `<userData>/browser-previews.json` so restored tabs load.

## Git

- The backend is the user's `git` CLI through `runGit` (`main/git.ts`) with
  `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `-c core.quotepath=false`;
  parsing lives in `git-parse.ts`. Contracts worth knowing: status is porcelain
  v2 `-z` `--untracked-files=all` on EVERY read - git's default collapses a
  new directory into one `docs/` row, which hid the files inside and made the
  discard handlers (they re-read status to resolve the clicked path) match
  nothing (a rename's origPath is the NEXT NUL token); refs/log use the
  unit-separator (0x1f) / record-separator (0x1e) bytes as field/record
  separators; log is `--date-order` (topo order opens a lane per merge on busy
  repos); `git diff --no-index` exits 1 on success; not-a-repo returns a
  FULL-shape object; `git:conflict`/`git:resolve` take repo-relative paths,
  `git:show` an absolute one; `git:diff` returns the raw patch + a `binary`
  flag; `runGitBinary` for bytes. `refs/stash` is out of `HISTORY_SCOPE` and
  stash nodes are a post-pass over `computeGraph` (`insertStashRows`), never
  synthetic commits.
- **Windows paths at the git boundary** (`main/shell-path.ts`, 2026-10-28):
  a path put in a variable git runs through `sh` (`GIT_EDITOR`,
  `GIT_SEQUENCE_EDITOR`, `GIT_SSH_COMMAND`) goes through `shellCommandPath`
  (forward slashes, single-quoted) - Git Bash ate `C:\…`'s backslashes and
  every Reword / app-key SSH push failed, and Windows temp sits under the
  account folder, which may hold a space. An absolute path git REPORTS
  (`--show-toplevel`, `worktree list`) goes back through `nativePath`: git
  says `C:/…`, the app's folders are `C:\…`. Renderer containment checks use
  `isWithin` / `relativeTo` (`lib/path-within.ts`), never
  `startsWith(`${base}/`)` + `slice(base.length + 1)`. Git for Windows ships
  `core.autocrlf=true` system-wide and the handlers read it - `git.test.ts`
  fixtures set it false. Never use `/dev/null/…` as an "unwritable" path in a
  test: on Windows it creates `C:\dev\null\`, and git's `/dev/null` then
  names that folder (every untracked diff came back empty).
- **Sidebar `+N -M` counts** (`lib/session/use-session-diff-stats.ts`) are
  one window-wide store every session view reads - per-view state froze in
  the mounted-hidden views and flashed stale counts on a switch. The active
  view (Sessions panel open) keeps each listed folder `fs:watch`ed +
  `git:watch`ed and re-reads it ~400 ms after a change; the 30 s poll is only
  a backstop (it used to be the sole trigger, so counts appeared only on a
  session click). It releases only the watches main accepted - main's refs
  are per window, not per caller. `git:watch` re-checks its map after the
  async git-dir lookup: two callers racing on one root opened twin watchers
  and one leaked. `git:sessionStats` and the drawer's `git:numstat` add the
  lines of every UNTRACKED file (`untrackedNumstat` in `git.ts`: `ls-files
--others --exclude-standard --full-name -- :/`, nested repos dropped,
  binary / > 2 MiB / past a 32 MiB read budget → null counts) - `diff`
  against HEAD never sees a new file, so a session that only wrote new files
  showed no counts while the Changes badge said 2 (2026-09-22).
- Every branch/worktree name the app coins is lowercase
  (`lib/git/branch-name.ts`); `checkoutRemoteBranch` keeps the remote's case.
  Unnamed worktree sessions branch as `<template>-<id8>`. `launchSession`
  (`lib/session/launch-session.ts`) is the single chokepoint for every session
  creation (dialog, task card, Jira, explorer): uuid → clamp label →
  `git worktree add` → seed (`main/worktree-seed.ts`: ticked ignored files,
  `.worktree/` and `.double0/` locked, path-escape refused, APFS clone) → eager
  `conversation:<sid>` / `setup:<sid>` ptys → optional `firstRunCommand` (may
  be a function resolved after the worktree exists - task images are copied
  to `.double0/task-images/` and cited by relative path; `.double0/.gitignore`
  is `*`).

## Workspace engine invariants (do not break)

- **Tear-off / tab transfer** (`main/index.ts` + `main/terminal.ts`):
  `setPendingTerminalOwner` is called SYNCHRONOUSLY before `tab:removed`
  (else a window closing on its last tab kills the shell before the adopt);
  hit-testing uses `screen.getCursorScreenPoint()` (DIP everywhere -
  `screenToDipPoint` is Windows-only) and `getContentBounds()` for client
  coords; `window:getInitialPayload` lives until the window closes
  (read-and-clear was the "ghost second app window on reload" bug); main is
  the authority on "open elsewhere" (`window:listExternal` /
  `window:externalChanged` carry `{ sessionIds, projectIds }`, each window's
  OWN view - the renderer's `lib/workspace/external-windows.ts` store expands
  the projects to their sessions); tearing off never navigates the app
  window and the released placeholder is content-area only (chrome stays
  live); delete cleanup is collection-driven (a live-query diff in
  `WorkspaceHost`), never imperative. Detached windows have NO
  `RouterProvider` - shared leaf panels must not use `useNavigate`/`Link`;
  explorer/editors use `useGitOptional()`, the vertical-tabs panel reads the
  layout context nullable.
- **Project windows** (2026-10-03): a
  project window is the FULL router + `_app` chrome (every rail tool,
  Projects included) scoped to one project by the `lib/workspace/project-scope.ts`
  singleton main.tsx seeds from a `{ kind: 'project' }` payload - never a
  `DetachedWindow`. Main's window table (`main/window-ownership.ts`, pure:
  main / project / session / tab per webContents) answers everything: what is
  external to whom, where a closing window hands its shells (a session window
  returns to the window hosting its PROJECT, else main; a project window
  always to main), who may bring back / destroy (`maySettle*`), the sweep
  lease. The `project:*` IPC lives in `main/project-windows.ts` (injected
  window/terminal deps, tested like git.test.ts); one window per project
  (`project:dropExternal` raises an existing one). Opening MOVES the project's
  live sessions: per tab `setPendingTerminalOwner` + per session
  `reassignSessionShells` BEFORE `project:removed`, exactly the session
  tear-off; closing / "Bring to this window" routes everything the window
  owns back with `reassignWindowShells` (a transfer it never adopted becomes
  the owner's replay mark) and `project:returnToList` carries the layouts the
  window synced (`project:syncLayout` from `WorkspaceSurface`). The main
  window shows an external project as the placeholder + monitor glyph on its
  project AND session rows (clicks raise the project window); inside the
  project window a click on another project goes to the MAIN window
  (`project:openInMain` → `project:navigate`; a missing main window is
  recreated and owes the navigation on its first `window:listExternal`).
  A bare `/workspace` and other projects' workspaces redirect into the scope
  (`scopedRedirect` in `_app` beforeLoad); Search Everywhere and the
  host's observers / deletion diffs walk `scopedSessions` only; a project
  window never writes `double0-last-project`. Chrome keys are per window KIND
  (`windowChromeKey`: `double0-project-*`, machine-local like the
  `double0-detached-*` set); every other `usePersistedState` key syncs across
  windows through the `storage` event. No relaunch restore in v1; Quit
  (`isQuitting`) never hands back.
- **The workspace is the only screen** (
  2026-11-01): no dashboard, no project page. Startup, a deleted project or
  session and every "open this project" go through `lib/startup-target.ts`
  (`startupTarget` / `projectOpenTarget` / `afterProjectDeleted` /
  `noProjectTarget`) and `goToTarget`. With no project at all the app shows
  `/workspace` - the chrome with an "Add your first project" state, gated on
  the projects collection being ready, no New session, healing into a
  project as soon as one exists. The New project dialog is ONE per window
  (`NewProjectHost` in the `_app` layout), opened only through
  `requestNewProject` (a project window's goes to the main window, host
  included). Pinning is gone: `sortProjects` reads `sortOrder` only and the
  `pinned` column stays unread (an older export still imports).
- **Every mounted session view has its own sidebar copy**: a list that
  looks the same across sessions (Projects, Sessions) keeps its scroll
  offset in `lib/workspace/shared-scroll.ts` (`useSharedScroll`, keyed,
  fed `isActiveSession`) - per-copy scroll made the list jump on every
  session click (2026-11-03). A new shared sidebar list needs the same hook.
- **Tool windows**: overlay vs stack is decided in `lib/workspace/dock-state.ts`
  (Changes / Pipelines / Tasks are exclusive overlays; projects / sessions /
  tabs stack); a takeover keeps the surface mounted-hidden
  (`className={open ? 'hidden' : 'contents'}`) so shells keep running; data
  providers gate on `active`. Treat the `pipelines → tasks` diff as the
  canonical "add a tool window" recipe. The rail catalog lives in
  `rail-nav.tsx`; reorder commits are `moveRailTab(id, section, beforeId)` (a
  neighbour, not an index, so settings-hidden tools keep their slot).
- **Eager spawn**: sessions start `conversation:<sid>` and `setup:<sid>` at
  creation with deterministic ids so the first mount adopts them;
  `addSetupTerminal` must reuse `setupPtyId` (a random id re-runs the setup
  command); the host's deletion sweep disposes the eager ptys of sessions that
  were never opened.
- **Keyboard**: `commands()` in `lib/settings/keyboard-shortcuts.ts` (core's
  `CORE_COMMANDS` + the extension's `commands`, each placed `after` a command;
  ids are stored in rebindings - never renamed) feeds both the Settings list
  and the palette's Actions tab. The keymap is read on first use and again
  when the command list changes, never at import. Three handlers by
  `group`: none = `workspace-shortcuts.tsx` (active session only), `app`
  (⌘, / ⇧⌘P / ⌘P) = `lib/use-app-shortcuts.ts` in the palette host, so they
  work with no session; `terminal` / `editor` = the focused xterm / Monaco.
  Off macOS no non-editor default may be a bare Ctrl+letter (readline's;
  the test enforces it). Reopen closed tab keeps editor + page tabs only
  (`lib/workspace/closed-tabs.ts`) - a closed shell is gone. Direction vocabulary is
  the user's: _vertically_ = side by side (new pane right), _horizontally_ =
  stacked. `⇧⌘Arrow` walks pane → tab → sidebar region
  (`lib/workspace/focus-regions.ts`: `data-focus-region` roots,
  `data-focus-item`/`data-focus-key` rows, `stepFocusItem` for ↑↓). The
  Sessions and Projects lists step on PLAIN ↑↓ only (`plainArrowStep`): the
  global handler moves focus in the capture phase and the same event then
  bubbles into the list, so a list that also steps on ⇧⌘↑↓ switches the
  session / project instead of leaving the panel (Projects since 2026-11-12).
  Every region's own arrow keys act only without a modifier (decided
  2026-11-19, superseding Tabs stepping on both): the explorer folded the
  focused folder on ⇧⌘← (`hasKeyModifier` / `plainArrowStep`). The walk
  itself passes from every text field in the workspace (a chat composer, the
  address bar, the find bar) - it dead-ended in the chat view; only a field in
  a popover / menu / dialog keeps ⇧⌘Arrow (`workspace-shortcuts.tsx`); anything
  that auto-focuses the surface must check `isSurfaceFocusHeld()`; focus
  visuals key off `data-focus-mode="keyboard|pointer"` on `<html>` (Chrome's
  `:focus-visible` is unreliable for programmatic focus) and a StrictMode
  effect must only CLAIM a pending focus request when focus actually lands.
  The 2px section focus frame is transient: a ⇧⌘Arrow press sets
  `data-focus-flash` (`flashFocusFrame`) for 3 s, a click ends it, and no
  frame shows while you just work or use the mouse (decided
  2026-09-22).
  macOS frees ⌘W by moving window-close to ⇧⌘W in the app menu; Win/Linux has
  no close accelerator so Ctrl+W reaches the shell (`winCombo` defaults avoid
  readline keys). Editor shortcuts are a rebindable `group: 'editor'` consumed
  by the Monaco wrapper.
- **Drag**: every list/grid reorder is @dnd-kit through `components/ui/sortable.tsx`
  - `lib/use-sortable-list.ts` (spread `handleProps` BEFORE your own
    role/aria, ghost-click guard, overlays portalled to body); the tab strip's
    5-zone split/tear engine (`lib/workspace/use-tab-drag.ts`) is deliberately
    custom. The Tasks board collision anchors on the overlay centre with
    clamped distance - `closestCorners` mis-drops into empty columns.
- **Search Everywhere** is mounted in the `_app` layout (not the host) and
  dispatches into the active session through `withActiveWorkspace` (queues +
  navigates when none is active). `SectionId`/`SECTIONS` live in a data-only
  file - react-refresh forbids non-component exports from component files.
  Its local file list (`main/search.ts`) is what git shows - tracked files
  still on disk plus untracked ones not ignored, a folder in no repo walked
  as is, nested repos entered, `.worktree` never - with a budget PER project
  (`MAX_PROJECT_FILES`) under one ceiling (`MAX_FILES`): one shared 20 000
  cap filled with a project's gitignored video frames and another project's
  files were never found (2026-12-11). A host's last list lives in main's
  memory only; the palette says "not connected" (never "unreachable" for a
  host nobody connected) and offers Connect - search never wakes a host.
- **Explorer** is a content-area sidebar inside the layout provider, not a
  dock panel; tree state persists per root; `revealInExplorer` bridges menus
  to a possibly-unmounted explorer and must deliver a held reveal via
  `queueMicrotask` (StrictMode re-runs the hydrate effect). Default is CLOSED.
  Open/closed is remembered PER SESSION (`project:<id>` for the session-less
  view) in `lib/workspace/explorer-open.ts`, machine-local, not a carried
  setting (decided 2026-09-25); the dock panels stay shared. The
  bottom panel's open state is remembered PER PROJECT
  (`lib/workspace/bottom-panel-open.ts`, machine-local, decided
  2026-11-30): every session of a project shares it.
- **Session templates** only seed the dialog - a session stores its resolved
  `start_command`; edits reach open layouts via `syncConversationTab`. The
  same dialog doubles as Edit session. Auto-naming follows the conversation
  terminal's OSC 0/2 title (`TerminalModeTracker.takeTitle()` →
  `terminal:title` → `lib/session/auto-name.ts`) until a manual rename sets
  `autoNamed = false`.

## Driving the real app

Automated tests first - most UI checks are now a component test. When something
genuinely needs the running app, see the `verify` skill
(`.claude/skills/verify/SKILL.md`: headless Chrome against the dev server with
`window.api` stubbed), and never drive or kill the user's live Electron
instance.

- **Find the live instance** with `ps -axo pid,command | grep double0-desktop`
  (its helpers carry `--user-data-dir=…/double0-desktop-dev`) and
  `lsof -nP -iTCP:5173 -sTCP:LISTEN`; `pgrep -fl electron-vite` can miss it.
- **Isolated second instance** (real ptys, adopt/replay, tear-off windows):
  `REMOTE_DEBUGGING_PORT=9333 pnpm dev -- --user-data-dir=<scratch>/ud` from
  the repository root (own userData, PGlite and single-instance lock; `HOME=`
  does NOT work - Electron reads the passwd home). Drive with `playwright-core`
  `chromium.connectOverCDP('http://localhost:9333')` - every BrowserWindow is
  a page (`page.title()` = `project › session` for a torn-off window); use
  `page.setViewportSize` (window-bounds CDP calls are unsupported; emulation
  resets when the connection closes, so keep resize-dependent steps in one
  script). Insert a project via `window.api.db.insert('projects', row)` (the
  folder picker is native) and navigate with `location.hash`. Real `claude`
  in a scratch folder costs nothing until you prompt. Its Vite lands on :5174;
  renderer edits hot-reload into BOTH apps, main edits need this instance
  restarted (`kill -9` the pids whose command line contains the scratch path).
- **Renderer-only Vite** when the user's `pnpm dev` is NOT running:
  `electron-vite dev --rendererOnly` still spawns Electron and dies in the
  sandbox; run plain Vite with a temporary `vite.drive.config.mts` INSIDE
  the repository root mirroring the renderer section of `electron.vite.config.ts`
  (root `src/renderer`, aliases, plugins, port 5173 strictPort). Delete the
  config and kill the server when done - a leftover :5173 blocks the user's
  own `pnpm dev`.
- **Stub rules** for the headless drive: `db.list` → zod-valid rows, `on*` →
  sync off-fn, `list*`/`*Ids` → `[]`, everything else → `{}` - one catch-all
  breaks either the `res.entries` guards (truthy `Array.prototype.entries`)
  or `ids.length === 0` early returns; the proxy's `get` trap needs
  `Reflect.has` so per-call overrides aren't shadowed. Capture
  `page.on('pageerror')` - a swallowed insert validation error is the only
  symptom of a silent no-op.
- **Locators**: every visited session keeps its view mounted-hidden, so scope
  with `:visible` + `.first()`; give an xterm click ~400 ms before a keypress
  (its deferred `term.focus()` races the shortcut handler).
- **Pty probes** are read-only and safe on the user's sessions:
  `stty -f /dev/ttysNNN size`; a fake full-screen TUI self-heals where Claude
  Code doesn't, so confirm against the real CLI before concluding.
- **Never SIGKILL a real `claude` you launched** (a python-pty probe, a
  scratch instance). Each fullscreen launch writes a boot record into its
  config dir's `.claude.json` (`fullscreenBootPending`) and clears it in its
  exit handler, which `kill -9` skips; the next launch counts every leftover
  as a strike, and two set `fullscreenAutoDisabled`: every new session of
  that account opens inline - input box at the top, `"tui": "fullscreen"`
  ignored - until `/tui fullscreen` or the next CLI version (the record is
  per version; read off 2.1.278). A probe inherits the session's
  `CLAUDE_CONFIG_DIR`, so it strikes the account the user works in
  (`probe_jump.py`, 2026-09-22). SIGTERM and SIGHUP - node-pty's
  `pty.kill()`, i.e. a tab close - clear the record even 4 s into startup
  (probed), so the app is safe; end a probe the way `scripts/probe-claude-*.py`
  do. Check: `fullscreenAutoDisabled` in `<config dir>/.claude.json`
  (`~/.claude.json` when the variable is unset).

@../pro/CLAUDE.md
