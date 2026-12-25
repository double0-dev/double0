# Conventions of the features under `pro/`

Read with `.claude/CLAUDE.md`, which imports this file. A path written `main/…`
may be `src/main/…` or `pro/main/…`.

## Remote hosts

- **Host model**: hosts live in the renderer's `double0-hosts` store
  (MACHINE_LOCAL, never exported) and are mirrored to main with `hosts:sync`
  (only while `features.remoteSessions` is on - `pro/renderer/hosts/features.ts`, ON in
  every build since 2026-10-31, Settings › Hosts marked experimental);
  `projects.hostId` names a project's host (null = this machine) and a session
  runs on its project's host - no column on `agent_sessions`. Main resolves a
  path to its host by the longest remote project root (`main/host-roots.ts` ›
  `hostOfPathNow`); a LOCAL project under a remote root is refused at add time
  (`projectPathConflict`). What main learns about a host is machine state
  (`<userData>/hosts/<id>.json`), never the store.
- **Where the code lives**: `pro/main/hosts/`
  (`start-hosts.ts` is `MainExtension.remoteHosts`: the host router every
  terminal goes through, the manager, forwards, host IPC, handover, origins,
  manifests; the rest of main reads it through core's `RemoteHosts` view in
  `main/remote-hosts.ts`, and core keeps the path-to-host resolvers so a
  remote project's folder never resolves to this machine) and the daemon's
  host half in `pro/daemon/` (`remote-serving`, `daemon-modes`, `host-*`,
  `remote-spawn`, `remote-fs`, `login-path`, `lsp-install`, `watch-plan`;
  relative imports only - the runtime's esbuild resolves only `@pro`) -
  `ssh-argv.ts` (argv builders, the
  stderr classes, the ControlPath layout; pure), `ssh-target.ts` (the target /
  port guard, import-free - the renderer imports it; `ssh-argv.ts` pulls
  `node:crypto` and must never reach the renderer), `ssh-bridge.ts` (the ssh
  child + ping), `runtime-install.ts` (probe, Node, push, verify - every step
  an ssh run through `HostShell`), `host-manager.ts` (Electron-free states and
  retries), `host-router.ts` (THE `TerminalBackend` main drives), `hosts-ipc.ts`.
  Host side: `daemon/daemon-modes.ts` (`start | connect | probe |
shutdown-idle`), `daemon/remote-spawn.ts`, `daemon/remote-fs.ts`.
- **The remote build id is `<version>-<sha256(bundle)[:12]>`**
  (`runtime-layout.ts` › `remoteBuildId`), never the dev entry's mtime: a
  rebuild pushes a runtime only when `out/main/remote/daemon-remote.js`
  changed. The bundle is built by the `remote-daemon-runtime` plugin in
  `electron.vite.config.ts` (esbuild, CommonJS, everything inlined but the pty
  package, which ships beside it with only the host's prebuild);
  `scripts/check-remote-runtime.mjs` runs after every build.
- **A host's terminals are never `lost` because the network went**:
  `DaemonBackend` `lossPolicy: 'patient'` reports `unreachable` and reconnects
  with backoff; only a reconnected daemon that no longer lists an id loses it.
  The router never spawns a remote id anywhere else and never fails it while
  the host is away - the spawn is parked. A `connectOver` client's `label` IS
  its `socketPath`, which `DaemonBackend` keys and reconnects by: it must be
  the socket's file name (a descriptive label made every reconnect fail with
  "not a daemon socket", caught live 2026-10-30).
- **A host's own private key** (Add host › Authentication › Private key,
  2026-11-01): pasted or picked in the dialog, sent once with `hosts:setKey`
  BEFORE the first connect, checked by the real `ssh-keygen` (`-y -P ''`;
  "passphrase" in its error = a good key with one) and kept as
  `<userData>/hosts/keys/<id>` 0600 (`hosts/host-keys.ts`) - never in the
  renderer store, never read back (the row shows the fingerprint only).
  Every argv of that host gets `-i <file> -o IdentitiesOnly=yes -o
IdentityAgent=none` (`identityOptions`, `%` escaped): a 1Password-style
  agent with many keys otherwise spends the server's MaxAuthTries first.
  Remove host deletes the file. Plain at rest, like `~/.ssh` and the git
  app keys - ssh reads keys from files only. Such a host has no password
  fallback (`PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`):
  a refused key without a passphrase is the `error` "refused this key", never
  the login tab - it asked for the root password after a wrong paste. A key
  WITH a passphrase still gets the tab (`keyHasPassphrase` reads the cipher
  off the file).
- **A Windows client** (2026-11-01, unit-tested only - never run on
  Windows): its ssh.exe has no ControlMaster, so every run of ours is
  BatchMode on its own connection and needs a key ssh can use without
  asking (agent or the host's own key). The login tab settles the host key
  only; a refusal right after it got through (`connect(id, { afterLogin })`)
  is an `error` naming the fix, never another tab (`signInNotReusable`) -
  the tab used to loop. The tab runs in cmd.exe / PowerShell, so its line
  comes from `loginShellLine` (a POSIX-quoted line ran nothing there).
  Forward SSH agent is off on Windows (a named pipe; `-R` takes socket
  paths only - main also drops any agent path `isForwardPath` refuses,
  which threw on every connect). Host folders joined in main use
  `pathFor(path)`, never `node:path` (`child-repos.ts` found no stacks).
- **Disconnect** (Settings › Hosts, `HostManager.disconnect`, 2026-11-02):
  drops the bridge, ends the master, stops retries and holds the host
  `idle` (`heldOff`) - `ensureConnected` (a project on it) never wakes it;
  Connect or a terminal opened there (`onParked`) does. Terminals keep
  running there and read Unreachable until then.
- **A ControlPath folder `ensureSocketDir` refuses is never used** - no
  master for that run (another user's master there would answer as the
  host). The login run is the master, so IT carries the keepalives.
- **Unreachable is reported only once the host is known down**: the router
  parks spawns quietly while a host connects (`markHostDown` from
  host-manager, or a dropped bridge, makes them unreachable) and `onParked`
  wakes a host that stopped retrying. One login tab per host across windows
  (`HostManager.claimLogin`).
- **`ClearAllForwardings=yes` (the bridge's) also clears command-line `-R`**
  (ssh_config(5)): the agent-forward run drops it and sets
  `ExitOnForwardFailure=yes` (`batchOptions({ forwarding })`). Each own-build
  bridge run binds a FRESH `agent-<hex>.sock` (a reconnect never passes
  through `start`, and sshd refuses to bind over a stale file); after the
  welcome `forwardAgent { live, name }` chmods it 600 and repoints the
  `agent/agent.sock` symlink - shells' `SSH_AUTH_SOCK` stays valid. **The
  forwarding run never uses the ControlMaster** (`ControlMaster=no`,
  `ControlPath=none`): a `-R` asked through a mux client is held by the
  master past the run and cannot be revoked. A switch change reconnects; OFF
  sends `forwardAgent { live: false }` first (the daemon unlinks link +
  socket, as when the holder's connection goes).
- **Host paths are POSIX on every client**: in fs.ts / git.ts `join`,
  `dirname`, `relative`, `resolve`, `isAbsolute` are host-aware shadows over
  `pathFor(path)`, and `nativePath` applies to LOCAL repos only
  (`reportedPath`). Never import them from `node:path` there again; test a
  Windows client with `setLocalPathForTest(path.win32)`.
- **Stop all on a host kills first** and ends its tabs only on a reached
  kill (`killAll(hostId)` false offline -> `sessions:stopAll` false); a
  remote watch's `ready` rejects on a refusal - fs.ts / git.ts await it and
  answer the error.
- **Remote paths run through `HostManager.runtime(id)`** (`hosts/remote-runtime.ts`,
  `setRuntimeResolver` in index.ts): git.ts / fs.ts keep their code. An
  `exec` sends only what the caller ADDED to `process.env` (`envOverlay`) -
  never the laptop's PATH / HOME; a remote `gitEnv` is git's switches only
  (no integration auth), sent as `ExecOptions.overlayEnv` - VERBATIM: a
  switch equal to the laptop's env would otherwise be dropped by
  `envOverlay` - and `background: true` adds `NO_PROMPT_ENV`. Path-keyed
  handlers `await runtimeReady()` (an in-flight roots read) first. Not
  connected = EHOSTDOWN, never a local file under the same path; a run in
  flight on a dropped connection rejects (outcome unknown, never re-sent).
  Branch on `runtimeFor(path).remote` / `.trash` for host-only behaviour
  (Show in folder, the OS bin, `/tmp` for Reword's editor files).
- **A host away is retried, never final** (2026-10-31): a host call waits
  up to `CONNECTING_WAIT_MS` (10 s) for a connect attempt IN FLIGHT
  (`HostManager.usableBackend` - a relaunch restores the explorer and editors
  before the first connect lands); a host known down or never woken answers
  EHOSTDOWN at once and is never woken by a call. In the renderer every
  surface that read a host while it was away retries through
  `onHostConnected` (`lib/hosts/host-status.ts`: the language clients, the
  explorer, an editor whose load FAILED - never a loaded buffer) - never a
  new copy of the `hosts:changed` feed. `fs:watch` keeps a remote watch whose
  first arming hit EHOSTDOWN (`{ ok: true, pending: true }`); the remote
  runtime arms it on the next connection. Every terminal adopt pushes the
  whole Inputs list (`terminal.ts` › `adopt`): the window's one
  `terminal:inputList` is answered empty while a host is away or connecting,
  and a rebuilt xterm (back from unreachable) forgets its list.
- **Main handlers that read a project's repo** (merge requests included) run
  git through `runtimeFor(path).exec`, never `spawn` - a host path spawned
  locally fails on the missing folder and read as "no origin remote".
- **Host ops are beside the chain and per connection** (`daemon/host-ops.ts`):
  results carry `{ err: { message, code } }` so errno codes survive; streamed
  answers go only to the asking connection through `emitTo` (drain
  backpressure, `setImmediate` between pieces), a reply BEFORE its transfer
  chunks (`OpResult.after`); a stale client gets `stale`. A running exec is
  not killed when its connection goes (a half-done commit must finish).
- **The launch plan rides in `spawn`** (`remoteLaunchRequest` -> the remote
  `prepareSpawn` -> `prepareRemoteSpawn`), materialised only for an id the
  daemon does not hold - preparing a live id would reset its usage capture.
  No integration args = `-l`; bash's `--rcfile` stays non-login.
- **Linux watches are per folder, capped** (`daemon/watch-plan.ts`: 250 000
  folders or 80 % of `max_user_watches`, ENOSPC -> polling the folders the
  explorer read - every `fs:readDir` under a polling root is its hint). macOS
  test watchers deliver their first events late: settle ~150 ms before
  writing in a watch test, or it flakes alone and passes in the suite; and an
  event written right after a per-folder watcher attaches can be LOST there -
  write the file again on every poll inside the `waitFor` (`writeUntilSeen`,
  host-watch.test.ts), never wait once for a single write.
- **`pkill -f <pattern>` through `docker exec sh -c` kills its own shell**:
  bracket a letter (`pkill -f '[d]aemon-remote.js connect'`).
- **A login `sh` may print into the bridge's stdout** (a profile banner):
  `connect` writes `BRIDGE_READY` first and `skipUntilReady` drops everything
  before it - never read the bridge stream raw.
- **On a Linux host a daemon renames itself** `double0-session-daemon <build>`:
  `pgrep -fa double0-session-daemon`, never `daemon-remote.js` (the title
  overwrites `/proc/<pid>/cmdline`; a `pkill -f daemon-remote` also matches
  its own `sh -c`).
- **Port forwards open only on the user's open** (`hosts/port-forward.ts`,
  2026-10-31): a remote terminal's servers are announced AS PRINTED
  (`forwarded[].open: false`) and nothing listens on this machine until
  `forward:open { ptyId, port }` (hosts-ipc.ts → terminal.ts ›
  `openServerForward`) - never bind on printed text (a postinstall or an
  agent can print any `localhost` URL). Every opener goes through
  `resolveServerUrl` (`openBrowser`, the new-tab page); a new surface that
  opens a server URL some other way must too. Once opened main holds it
  (holder `pty:<id>`, never a window) until the `done` mark,
  `disposeTerminal`, the exit or `onHostRemoved` (`forgetHostServers` +
  `releaseHost`). **A closed remote tab's exit never comes back** (the
  router's `kill` drops the route): anything keyed on a terminal's exit must
  also let go in `disposeTerminal` (caught live 2026-10-31). The listener
  survives a bridge drop (same port); the port is remembered in
  `<userData>/hosts/forwards.json` (debounced), and a browser tab restored
  onto it re-opens the forward (`restoredServerFor`).
  Every forward to a host closes on Remove host / Remove runtime / Remove
  everything (`onHostRemoved` / `onHostRuntimeRemoved` → `releaseHost`), the
  "Forward a port…" ones too; a host that is only away keeps them, listed
  with Stop in Settings › Hosts. Stopping a forward lifts the chip's
  open-time dismissal (`servers.ts` › `setUrls`) so the server is announced
  again; a browser tab that saw the forward open never re-opens it through
  the restore path. A forward's tab reads `<host label>:<port>`
  (`forwardedAddress`, `browserTabTitle`), never the local `127.0.0.1` origin.
- **Forward streams** (`daemon/host-forward.ts`): the daemon dials
  `127.0.0.1` then `::1` - the host is fixed in code, only the port comes
  from the wire; data / close / acks are CASTS handled beside the chain
  (`castRunsBesideChain`) in arrival order, never a call per chunk. A 1 MiB
  window BOTH ways: the daemon pauses its server socket (`forwardAck`), the
  laptop pauses the browser socket (`forward-ack` once the server's socket
  flushed an upload); at most 8 pieces in flight to the bridge. Slots are
  taken before the dial (5 s timeout).
- **macOS hosts**: the darwin pty builds are the package's release assets,
  pinned (tarball AND each file) in `pro/scripts/remote-runtime-pins.json`,
  fetched by the build into the gitignored `resources/remote/pty/`; a build
  that cannot fetch them warns, `pnpm build` checks with
  `--allow-missing-downloads` (release paths check strict), and connecting a
  host whose pty build is missing is refused before anything is written
  (`runtime-install.ts` › `missingPty` - the verify probe never loads pty). Each
  ABI's `spawn-helper.abi<N>` is moved to `build/Release/spawn-helper` by the
  push (node-pty forks through it; a runtime without it cannot spawn). A darwin
  daemon sets no `process.title` (process-title.ts) - find it with
  `pgrep -fl daemon-remote.js`; it lays the account shell's `-ilc` PATH over its
  own (`daemon/login-path.ts` - `sh -lc` never reads `~/.zprofile`, where
  Homebrew lives), and with no TMPDIR its agent files go to a private
  `/tmp/double0-<uid>` as on Linux (`private-tmp.ts` › `isSharedTmp`).
- **Live checks run against a throwaway container**, never the user's hosts
  or `~/.ssh/config`: an sshd image with a scratch key, an ssh wrapper that
  passes `-F <scratch config>` (`IdentityAgent none`, its own known_hosts),
  driven by a node script over the real main modules.
  Two "laptops" = two HostManager + HostRouter pairs with their own
  ControlPath folders; a script importing `handover.ts` (or anything over
  `ipc-util`) runs with a `node --import` hook that stubs `electron` and
  `@electron-toolkit/utils`.
  A live drive must never call the host with a SYNCHRONOUS `docker exec`
  while it waits on something the laptop answers (a `d0 browser` relay):
  `execFileSync` blocks the event loop, and it read as a 50 s timeout.
- **Chats on a host**: `HostChatRouter`
  (chat-backend.ts) sends a session to its folder's host - one
  `DaemonChatBackend` per host over `HostManager.chatChannel`, local
  otherwise; `stopAll()` is this machine only (a stopping quit),
  `stopAllOn(hostId)` is Settings. A host launch is `{ env: {}, envFrom:
'host' }` - never `deps.env` or `prepareChatLaunch` (no OpenAI key leaves
  the laptop; the Codex key chat is refused for a host). The host's
  `ChatHost` takes `hostEnv` and REFUSES a launch without `envFrom` (and a
  laptop daemon refuses one with it); its logs are 0700 / 0600 and cross the
  bridge only as `chatReadLog` pages - never a log in one reply. A chat op
  that throws must still answer (`chatCallOn`'s try/catch: a refused launch
  left the call unanswered). Every attach of a host's daemon runs
  `announceHost` (a `chat-reset` for every chat known there): the backend's
  own resync reloads only chats mid-turn. Existing chat ops are not in
  `CAP_OF_OP` (the laptop's daemon lists no remote caps) - main checks
  `supports(hostId, 'chats')` before it routes. A host's chats reconcile on
  its first attach in a launch (`reconcileChatStatuses(…, { hostId })`), its
  late away alerts go to the main window (`chat:awayLate`), and a delete
  while it is away is queued in `<userData>/hosts/<id>.chat-forgets.json`.
- **`d0 browser` on a host**: the host's daemon owns
  the socket (`browser-<build>.sock` beside its own) and its key
  (`~/.double0/daemon/browser-agent.key`); the token is minted THERE, so it
  never rides in a `LaunchPlan` (the plan carries `agentTools: true` only, when the
  welcome lists `browser`). Main answers a relayed request through
  `browser/agent-relay.ts`, which accepts a pty only from the host that runs
  it (`hostRouter.hostOf`; `chat:<sid>` by its row) - break it and the test
  goes red. A host agent's `localhost` opens through the forward under the
  holder `agent:<ptyId>` (released with the terminal; `agent:chat:<sid>` on
  delete), a relayed `d0-preview:` URL only when its token is that host's,
  and a screenshot goes back with `transferPut` - the daemon writes it under
  `~/.double0/browser-runs/` and puts its path first. `d0` there is the
  runtime's Node (`daemon/host-d0.ts`).
- **The `d0 browser` deadline** is 45 s, extended once the origin question is
  asked (128 s from the start, at least the 120 s answer time): it used to
  time a slow "allow" out (agent-server.ts › `confirming`).
- **Previews of host files**: a `d0-preview` token may record a host
  (`PreviewRegistry` entries `[token, folder, hostId]`); the handler reads
  through `runtimeFor(folder)` with the realpath check ON THE HOST, 32 MB,
  whole files (no range), and serves nothing once the folder resolves to
  another host.
- **Several apps share a host daemon; the local one is never touched**:
  the multi-client rules (resize intents, per-client flow control,
  peers, kill notices) are on only for a daemon whose caps list
  `resizeIntents`. A resize with no kind goes out exactly as before -
  terminal.ts and the router omit the argument rather than pass `undefined`
  (a mock asserting three args failed on the fourth).
- **Every renderer pty resize goes through `resizePty`**
  (`lib/terminal/shared-grid.ts`): `claim` within 10 s of typing, pasting or
  clicking into that terminal, else `passive`; never call
  `window.api.terminal.resize` directly. A `terminal:grid` with `own: false`
  fits the xterm to the other computer's grid and never resizes the pty; the
  next keystroke or click into it refits and claims. Focus alone never claims.
  While following, every passive refit path must call `holdFollowedGrid`
  first and every jiggle skip `followsOther` - a follower's rows-1 step or
  refused refit reached the other laptop's program. Intents carry a `seq`;
  `DaemonBackend` drops another app's grid while its own claim is in flight.
- **A paused client is counted, never stalls the others**
  (`daemon/flow-accounting.ts`): with several clients the pty stops only
  while all paused it; past 4 MiB a client gets `snapshot-needed` and nothing
  more of that terminal until it re-`adopt`s (main answers with the
  reachable path). `kill` / `killAll` from one client reach the others as
  `exit` - a kill reports no exit of its own.
- **A call whose reply died with the bridge is outcome unknown**
  (`OutcomeUnknownError`, `EOUTCOMEUNKNOWN`, same message): a remote spawn
  comes back `'unknown'` and the router re-parks it - never `false` (that
  would show an exit for a shell that may run) and never a blind retry on
  another id. `'unknown'` never leaves the router.
- **Agent forwards are per connection on the host** (`host-ops.ts`): the
  last to turn it on holds `agent.sock`, the link moves back to another
  laptop's live forward when it leaves; never sweep every other
  `agent-*.sock` - a fresh one may be another laptop's run that has not said
  `forwardAgent` yet (only unheld files older than 10 min go).
- **Each laptop has its own database**: a second laptop sees a host's
  sessions through `~/.double0/sessions/<id>.json` manifests
  (`hosts/session-manifests.ts`; main's `SessionManifestSync` writes them
  from the row on add / rename / folder change and removes them on archive
  and delete) and opens one with the SAME session id, so its tabs adopt the
  running terminals. Only `conversation:` / `setup:` / `commands:<id>:` ids
  join; "+" tabs stay per laptop. Every folder in a manifest must lie in its
  project (root in worktree) - checked in main AND in the renderer's plan -
  and main refuses a LOCAL spawn for any terminal id naming a remote
  project's session: a folder outside every remote root resolves local.
- **Handover** (`pro/main/hosts/handover.ts` + pure `handover-git.ts`; renderer
  `pro/renderer/hosts/handover-plan.ts` + `handover.ts`, `pro/renderer/hosts/handover-dialog.tsx`):
  the new session's id is fixed before launch so `handover:transcript` can
  pin its record (`<records>/<newSid>` = the Claude id) and its launch
  resumes - never move the copy into a `firstRunCommand` hook. Every refusal
  must be known before the commit and push: no own worktree, origin's default
  branch (main refuses it too), the branch checked out on the target
  (`handover:targetCheck` in `prepareHandover`), a Windows side. The source
  session's shells are ended through main (`handover:endSource`, any window's)
  - a renderer `dispose` is refused for a shell another window owns. The target
    branch only fast-forwards (`EDIVERGED`), a branch checked out in any
    worktree there is refused (`ECHECKEDOUT`), a retried push never makes a
    second WIP commit. Probed (CLI 2.1.316, Mac and Linux): `--resume <id>` looks
    in the RUNNING folder's slug, across config dirs and homes; the `cwd`
    rewrite is kept though not required; the CLI appends to a resumed copy.
    git.ts exports `runGit` / `remoteGitError` for it.
    The pushed WIP commit names only user-chosen host labels (`WIP: handover
to <host>` / `from <host>` / `from <a> to <b>`), never this computer's OS
    hostname; `handover:commitPush` takes `toHostId` and refuses an unknown
    one. `prepareHandover` re-reads the live `agent_sessions` row (the dialog
    holds a stale copy). `normalizeRemote` reads `host:/abs/path` as
    `ssh://host/abs/path` - only `scheme://` is excluded from the scp form.
- **Relayed `d0 browser` requests are not the user's say**:
  anything running as the user on a host
  can send them. A port a terminal of that session on that host announced
  opens freely (`sessionAnnouncesPort`); any other asks once per (host,
  port), nothing bound before the yes. A command on a tab whose page is not
  that host's (its forward, its `d0-preview:`, `about:blank`) asks once per
  host and origin. Host-supplied bodies are capped here: transfers at their
  announced size / 64 MiB, a paged chat log at 2x its cap, a handover
  transcript at 64 MiB (stat first).
- **New host surfaces**: every
  new surface is gated by a daemon cap appended to `REMOTE_CAPS` (`usage`,
  `index` so far), checked through `HostManager.supports(hostId, cap)`; a
  host whose daemon lacks it keeps the MVP state. `HostStatus.caps` is what
  the attached daemon announced (the popover's "Update the runtime on …").
  DETECTED and task images ride the `files` / `transfer` ops - no new cap.
  Host-wide events (`usage` / `usage-gone`) go to every own-build client
  through `DaemonServerOptions.hostEvents`, and main hears every host's op
  events with `HostManager.onOpEvent` / attaches with `onAttached` (fires on
  every reconnect: re-list there, events missed while away are gone).
- **Usage accounts carry their machine** (`machineAccountKey`:
  `host:<id>|<provider>:<dir>`, never merged by email - a Mac host can hold
  the laptop's very path). The host's daemon (`daemon/host-usage-watch.ts`)
  applies the news rule (claudeFreshness / Codex pid) so repaints never cross
  the bridge, judges Codex pids on the host and asks the host's own CLIs
  (`usageAsk`, shared `daemon/usage-ask.ts`); main never runs a local CLI
  for a host account. **A killed tab leaves no exit event** on any daemon
  (`PtyHost.kill` drops the terminal first): the remote watch removes the
  capture of a pty this daemon spawned and no longer holds (`isGone`) on its
  next scan (up to the 30 s rescan) - found live, a closed Codex tab stayed
  mapped. Never "every pty it does not hold": the captures folder is shared
  by every build's daemon, and an older one drains its terminals after an
  update.
- **Search walks a host on the host** (`fsIndex`, `daemon/host-index.ts`:
  the explorer's HIDDEN set plus `.worktree`, relative paths, 20 000 files /
  4 MiB): `search:listFiles` answers `{ files, pending, unreachable }` at
  once, a host's list lands later and `search:indexChanged` re-asks. Tree
  changes come from the host's `fs-changed` events, mapped back to absolute
  paths through the remote runtime's `remote.watchRoot(watchId)` (event paths
  are relative to the watch root); a changed tree re-walks no sooner than 5 s
  after the last walk (an agent editing while the palette is open).
- **Host guards**: `repos:target` / `repos:clone`
  keep `EREMOTE` (before any local `mkdir` / `git`) only for a host this
  machine cannot run on - unknown, or any host while the flag is off
  (`runtimeOfHost` is null then: hosts are synced only with it on);
  `cloneEntryFor` hides a remote project's entry only without
  `remoteClones`; `chat:open` / `chat:prompt` refuse a host session whose
  daemon lacks `chats`; `taskImages:copyToDir` writes through
  `runtimeFor(destDir).fs` with `pathFor` joins.
- **A run on a host at a folder no project covers yet** (a clone's parent,
  the clone search, origins of its projects) takes the runtime by id -
  `host-runtime.ts` › `runtimeOfHost(hostId)` - never `runtimeFor(path)`,
  which reads such a folder as local. A host clone (`cloneOnHost`) passes NO
  `env` (only `GIT_OPTIONAL_LOCKS` + `NO_PROMPT_ENV` as `overlayEnv`, so no
  token, askpass or ssh wrapper travels) and `--` before the URL; progress
  and Cancel go through `ExecOptions.onStderr` / `signal` (`execCancel` on a
  host). The renderer never sends a URL: `repos:cloneFromProject` reads the
  LOCAL origin with `git config --get remote.origin.url` - never `remote
get-url`, which applies this machine's `insteadOf` rewrites - and
  `cloneOriginOf` refuses `ext::`, `file:`, local paths, `-…`, `git://`
  and strips credentials.
- **A host learns a hosting service's ssh host key from double0**
  (`hosts/provider-host-keys.ts`): GitHub /
  GitLab / Bitbucket keys are pinned and appended to the host's
  `~/.ssh/known_hosts` before an ssh clone; `runGit` on a host re-runs once
  after a host-key refusal for a pinned service. Only when the host lists no
  key for it (`ssh-keygen -F`) and its ssh config does not send the name
  elsewhere (`ssh -G`) - never replace one, never `accept-new`. A
  test runtime that falls back to this machine's exec must answer `sh`
  itself (`git-remote.test.ts`): the script would write to the real
  `~/.ssh`. A refused ssh clone offers Forward SSH agent once, on a click,
  and clones again only once the status says `agentForward: 'live'`.
- **Forward SSH agent offers the keys of the accounts connected in double0
  first** (`hosts/app-agent.ts`, decided 2026-11-01): an `ssh-agent`
  of the app's own, in a 0700 temp folder, holding ONLY the
  `double0_<provider>_ed25519` keys integrations.ts made and registered
  (`appSshKeyFiles`) - the server can clone and push as that account, the
  key never leaves this computer, the user's other keys stay unexposed.
  Without such a key it forwards the agent ssh would use for that host
  (`hosts/local-agent.ts`): `IdentityAgent` from `ssh -G <target>` when it
  names a live socket, else `SSH_AUTH_SOCK`; `none` forwards nothing. Never
  start the app agent on Windows (named pipes). A
  1Password user's `SSH_AUTH_SOCK` is macOS's own, EMPTY agent - forwarding
  it made GitHub refuse every host clone as if the account lacked access
  (2026-11-01). A refused host clone whose forwarded agent holds no keys
  (`ssh-add -l` exit 1 on the host) says so (`EAGENTEMPTY`); one whose keys
  were all refused names them by comment (`EAGENTREFUSED` - listing needs no
  1Password approval, only signing does) and says key FILES are never
  forwarded.
- **A host project Run on makes or reuses is listed under the local project**
  (`projects.linkedProjectId`, `lib/projects/linked.ts`, decided
  2026-11-01): its sessions show in that project's sidebar, and it is no row
  of its own (Projects panel, Search Everywhere). Display only - main still reads it as a project (host
  roots), and `project` in workspace-chrome stays the session's OWN (cwd,
  git, explorer); only the lists use `listProject` / `family`. No foreign
  key: a link to a missing project reads as none. A project window hosts the
  linked host sessions too: `scopedSessions` / `inProjectScope` /
  `externalSessionIds` / `projectWindowDescriptor` take the projects (a
  caller that omits them sees own sessions only), and a torn-off session
  tells main its LISTED project id - main's `window-ownership.ts` knows no
  links and returns / settles it by that id.
- **Run on a host is "Git repository" (default) or "Plain terminal"**
  (decided 2026-11-01): plain asks git nothing - no origin lookup, no
  clone, no worktree, no Session root - and on Create makes (or reuses) a
  project for the picked host folder (the home by default) and starts there -
  named after the host for its home (`plainProjectName`), reused after that,
  and the dialog says which project its sessions go under before Launch.
  Remembered per project and host (`plainHosts` in `double0-project-siblings`).
- **New session's Run on, laptop seed and host row are Pro's `usePlacement`**
  (`pro/renderer/hosts/new-session-placement.tsx`): core's
  dialog mounts what it returns (`lib/session/placement.ts`) and calls
  `commit()` on Launch - never put host state back into the dialog.
- **One sibling resolver** (`pro/renderer/hosts/siblings.ts`) for Run on and the
  handover: exact = same normalised origin; an alias host or a case-only
  difference is `possible` and never picked by itself; several exact = the
  user picks (remembered in `double0-project-siblings`, MACHINE_LOCAL, with
  each project's last Run on host). Origins come from
  `projects:origins` - ONE `sh -s` run per host, never a call per project;
  the clone search's bounds (2 levels, 300 folders looked at, 10 s) are
  constants its test asserts.
- **Stopping a forward forgets the opened port first**
  (`terminal.ts` › `forgetOpenedPort`, then `PortForwards.stop`): left in
  `openedPorts`, the terminal's next server change re-bound it through
  `setWanted` - a listener the user never asked for.
- **Files from this computer go through `main/upload.ts`**:
  the explorer's drop (`fs:upload`, every root - a local one too) and the
  laptop seed (`git:seedFromLocal`, 0600, build output refused across
  platforms by `build-output.ts`, which the renderer imports too). The
  renderer never reads a dropped file's bytes: the preload's `files.pathOf`
  (`webUtils.getPathForFile`) hands main the path, main reads it. Every file
  lands as `<name>.double0-upload-<id>` then `rename` - never write an
  upload under its real name; a clash is answered before anything is
  written (`{ clash }`, the renderer calls again with the choice). A host
  `writeFile` body over 256 KiB carries its `sha256` (checked by the daemon,
  optional key - an older daemon ignores it) and takes `signal` /
  `onProgress`. A destination outside every project root resolves LOCAL.
- **A host root's language server runs ON the host, never here** (
  `daemon/host-lsp.ts` + `lsp-install.ts`): `lsp:start` for a host
  root answers `EHOSTDOWN` / `UNSUPPORTED` rather than spawn locally, keys
  are `${wcId}::${hostId ?? 'local'}::${language}::${root}`, one server per
  window. The host frames the stream in BYTES (`LspFramer`; a declared
  length past 4 MiB kills the server) and kills a connection's servers when
  it goes - a server never holds the idle exit; a bridge drop is not a
  crash (the renderer restarts the client once `hosts:changed` says
  connected). `lspOpen` names a language, never a binary (`bin` / `args`
  must be the registry's - `language-registry.ts` is bundled into the
  daemon, keep it pure); `lspInstall` takes the registry's exact tarball
  list and the host checks every body's integrity, relayed or fetched.
- **Agent CLIs sign in ON the host** (
  `hosts/agent-sign-in.ts`): Settings › Hosts › Agents runs the CLI's own
  login in a host terminal (`host-signin:<hostId>:<kind>:<nonce>` - the id
  names the host; a plain shell, no launch plan, the TABLE's command, never
  the caller's). Never push a token or copy a credential file to a host. A
  printed page opens only on the agent's own origins (main re-vets in
  `openSignInPage`), and a `localhost` callback is forwarded only for a
  table port, on THIS computer's same port or not at all
  (`hold(…, { localPort })` never falls back). `claude setup-token` is a CI
  token, not a sign-in; cursor-agent's `status` starts a login - never run
  it as a check. A failed check reads unknown, never signed out. Install
  is a button of the "Open a terminal…" dialog only (the list shows
  installed CLIs only) and types the vendor's installer from the table;
  detection also
  looks in the installers' folders (`homeBins`) - the daemon's PATH is read
  once and OpenCode's folder is on `.bashrc` only - and every typed agent
  command carries `AGENT_PATH`. Every shell double0 starts (here and on a
  host) APPENDS the installers' folders that exist (`agent-bins.ts`: in our
  zsh / bash rc after the user's files, in each launch script, in
  `spawnEnv` and the daemon's per-call `baseEnv()`) - root's Ubuntu profile
  never adds `~/.local/bin` and Debian's `/etc/profile` resets PATH, so an
  installed `claude` read `command not found` (2026-11-01). A remote
  `exec` needs a host folder (`cwd`, the host's home here) - without one it
  is refused, which every fake runtime in a test happily skips (found live).
- **Remove everything** (Settings › Hosts): `removeAllFiles` in
  runtime-install.ts deletes `~/.double0` + double0's `/tmp` folders, never
  projects; it shares Remove runtime's guards (`HostManager.removeFromHost`)
  and its host script refuses while ANY double0 daemon of the account runs
  and a `DOUBLE0_HOME` of `/` or `$HOME`. Its test runs the script under a
  real `sh` with HOME / TMPDIR / the tmp base in a scratch folder - never
  let it reach this machine's `/tmp/double0-<uid>`.
- **The editor's host URIs never reach a host's server** (`lib/monaco/lsp-uri.ts`):
  a host client gets the URI converters (strip / add `d0-host.<id>`), a plain
  `file:` workspace folder and the selector `//d0-host.<id><root>/**` - the
  languageclient matches patterns against `fsPath`, so a bare `${root}/**`
  matches no remote model. A jump to a host file outside every project root
  keeps the host on the tab (`Tab.hostId`, `editor-open-target.ts`) and is
  read with `fs:readFileOnHost`, read-only - by path alone it would resolve
  to THIS machine.

## Device tab

- **The iOS helper is compiled on the user's Mac**, never shipped built:
  `pro/native/ios-helper/` (adapted from an MIT helper - NOTICE.md, listed
  in the notices through `pro/scripts/build.mjs` › `NOTICE_DIRS`) is copied
  to `out/main/device/ios-helper` (unpacked) and `helper-build.ts` compiles
  it with the selected Xcode into `<userData>/device-helper/<xcode build>-
<source hash>/`. It needs the full Xcode; it runs under
  `device-helper.sb` (`sandbox-exec`) - a denied rule HANGS CoreSimulator
  instead of failing, `DOUBLE0_DEVICE_HELPER_NO_SANDBOX=1` tells the two
  apart. Under the profile the helper writes only to temp: screenshots come
  back as bytes, and its frame socket lives in a 0700 folder in
  `os.tmpdir()` (a path under the scratchpad passed the 104-byte cap and
  failed `listen` with EINVAL).
- **Never Simulator.app**: simulators boot with `simctl boot` and nothing
  opens a window (the window-show rules above apply). The DETECTED Xcode
  run row keeps its old `open -a Simulator` line only while the device tab
  is absent (turned off, a host's folder: `commands.ts` › `devices`).
- **A detected run row on a device**: the row carries
  `device { platform, appId? }`; the dock asks `devices:runTarget` (the
  session's active device of that platform, else a running one, else an
  iPhone that can boot) and types `DOUBLE0_DEVICE=<native id>; <line>` -
  a shell variable set on EVERY run, empty when there is none, never the
  terminal's env (the dock's shell outlives a run). The line falls back to
  the first booted simulator, then the first iPhone, boots it with `simctl`
  while the build runs, and targets the UDID, never `booted`; Android passes
  the serial as `ANDROID_SERIAL` through `env ${DOUBLE0_DEVICE:+…}` (zsh
  splits no unquoted expansion - `-s "$X"` inside `${:+}` is one word
  there). The bundle id / application id comes from the project only when
  plainly written (`bundleIdOf`, `applicationIdOf`) - else the logs follow
  nothing, never a guess. `command-detect-mobile.test.ts` runs the lines
  under real sh / zsh / bash over fake tools.
- **Frames never ride IPC**: `devices:subscribe` hands the window a
  `MessageChannelMain` port (`webContents.postMessage('devices:port', …)`),
  the preload re-posts it to the page (`d0-device-port`), WebCodecs decodes.
  The fanout joins SPS/PPS to the next keyframe and cuts a window more than
  30 frames behind to the next keyframe. A hidden tab unsubscribes.
- **A device tab holds no device id in the layout** (ids are per machine):
  `double0-device-tabs` (MACHINE_LOCAL) maps tab id -> device. Core knows
  the tab only as an extension tab kind (`RendererExtension.tabKinds`).
- **An agent's action waits for the screen by frames, and frames lie**
  (2026-11-30, a tap took 7.5 s): the scrcpy server repeats the last frame
  every 100 ms by default (`video_codec_options=repeat-previous-frame-after`
  is set to 1 s) and a caret or a clock repaints all the time, so `settle.ts`
  stops on silence OR on a trickle, capped at 3 s. A `uiautomator dump`
  costs a flat ~2 s (process start; `--compressed` is no faster): a tap by
  label reuses the tree read after the caller's last action for 10 s
  (`TREE_REUSE_MS`), reading again only when the label is not in it.
- **An Android screen server can die under a watching tab** (another
  copy of the app on the same emulator, a crash): the stream is the
  device's, not the server session's (`frameSinks`, one `seq` per device),
  and a session that ends while a watcher is there starts again after 1 s,
  2, 4 (five tries in a row). Before (2026-11-30) the tab kept its last
  frame for good while the next click started a server whose video went
  nowhere - "frozen, cannot click". A window whose decoder breaks asks for
  a keyframe over its port (`{ keyframe: true }`).
- **A tab must draw a still screen that started before it** (2026-12-01,
  found filming the device video): the iOS encoder runs with
  `MaxFrameDelayCount` 0 (with 1 VideoToolbox held each frame until the
  next, so a home screen never sent its first one), the Android backend
  keeps each device's codec config and hands it to a sink that comes later
  (the server sends it once a session - an agent's `d0 device` that started
  the session first left the tab on "Waiting for the screen" for good), and
  the fanout joins the config to every keyframe. `devices:subscribe` stores
  its entry before its first await (a tab's effect that re-ran unsubscribed
  while it was in flight; the first subscription stayed open beside the
  new one), and a tab that has drawn nothing asks for a keyframe every
  1.5 s. Test a stream change from a STILL screen, opened after something
  else attached the device.
- **A `d0 device` path is the agent's**: relative to its folder, never
  main's (`install build/acme.app` read as "no file"). iOS log errors from
  Apple's own subsystems (`com.apple.*`) are info - a launch printed a dozen
  framework "errors" into every action's answer.
- **Name the tab kind from `devices/device-kind.ts`**, never from the
  layer: `d0-bridge.ts` once imported it from `device-layer.tsx`, which
  pulled the device UI, the chat store and the auth state into every test
  that loads the bridge (a mock without `onPlanGranted` failed the Agent
  tools section's test). A device tab opens from the "+" menu (in the
  pane) and from the pane's own button beside the browser's (to the right) -
  both, decided 2026-11-30.
- **`d0 device`**: reading is free once a device is attached to the session
  (the user's own attach counts); acting asks once per session and device
  (`confirm-device`), `open-url` every time; a relayed request is refused;
  input answers the settled screen (`DeviceManager.settle`: no frame for
  400 ms) and the app's new errors. A new renderer module added while the
  dev app runs may need a page reload before it takes (hot reload kept the
  old view once).

## Plan usage in the status bar

- **Where it lives**: the popover (`pro/renderer/usage/`,
  `RendererExtension.statusBarItems`), main's accounts and `usage:*` IPC
  (`pro/main/usage/agent-usage.ts`, started as `MainExtension.statusLine` by
  `start-usage.ts`), the status line script (`status-line.ts`), the CLIs' asks
  (`usage-ask.ts`) and the host ops (`pro/daemon/usage-protocol.ts`; the
  `usage` cap is in `PRO_REMOTE_CAPS`). `src/` keeps only the
  `DOUBLE0_USAGE_FILE` env the `codex` shim and the `ended` hook honour.
- `pro/main/usage/agent-usage-model.ts` - the capture format, account
  keys/labels, both CLIs' window parsing and the user status line
  resolution; `agent-usage.ts` only wires the captures folder, the watcher,
  `codex app-server` and IPC around it. Renderer twin:
  `pro/renderer/usage/usage-view.ts` (which account the focused tab shows,
  tones). `status-line.ts` and the model are pure node (a host's daemon
  materialises with them) - relative imports only.
- Captures of live ptys survive a restart: the startup sweep keeps every
  pty the session daemon still runs (`liveTerminalIds`).
- **Usage limits**: the injected settings
  carry a `statusLine`, which takes the slot from the user's own
  (`--settings` is the command-line tier). `STATUS_LINE_SCRIPT` writes the
  status JSON (`rate_limits`) + its `CLAUDE_CONFIG_DIR` to
  `$DOUBLE0_USAGE_FILE`, then runs THEIR command from the per-pty table main
  writes beside it (`<file>.statusline`) - never change the status line
  without that chain, or every user's own line vanishes. An account is a
  config dir (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), reported by the running
  agent, never read off the start command (a wrapper may pick it per resume
  id). No login token is ever read: Claude numbers only come from its status
  line; Codex's from `codex app-server` (`account/rateLimits/read`), the
  `codex` shim beside the `claude` one recording the tab's CODEX_HOME.
  Each Claude process reports the limits of ITS OWN last API response and
  re-runs the status line on every repaint (every second with a clock), so a
  capture is news only when `claudeFreshness` (limits +
  `cost.total_api_duration_ms`) moved for that pty - otherwise an idle tab
  wrote its hours-old numbers over a busy tab's and every repaint rewrote
  `accounts.json` and pushed to every window. `CLAUDE_CONFIG_DIR=~/.claude`
  is a different login than unset (keychain entry named after the variable,
  read off 2.1.278): its own account, key `#set`, tag `~/.claude`. A tab maps
  to an account only while the agent runs: SessionEnd removes the capture
  (not for `clear`/`resume`), a Codex capture carries the CLI's pid (the shim
  execs) and goes when it exits, and startup sweeps the captures of every
  pty that did not survive the last run. The user's line gets the stdin
  newline `$(cat)` strips put back (a `read` there fails without it).
  On Windows the script runs under Git Bash: the capture's `$PWD` is
  `/c/...` (`fromMsysPath`) and the lookup table carries each dir's
  `/c/...` spelling too (`msysPath`).

## Usage insights

- **The agents' own logs, indexed in a worker** (`pro/main/usage-insights/`,
  out/main/usage-insights-worker.js through `pro/scripts/build.mjs` ›
  `mainEntries`): Claude transcripts INCLUDING `<session>/subagents/*.jsonl`
  (a third of the tokens), Codex rollouts, OpenCode's db through
  `node:sqlite` read-only (never the `sqlite3` CLI, never a write). Main
  never reads a log; the worker starts on first use and ends after 60 s idle.
- **A Claude response counts once per `requestId`, with the LARGEST figures
  seen** (`buckets.ts`): the earlier entries of a response carry a
  placeholder `output_tokens` (8, 16), and a copy of it sits in other
  subagent files. Codex counts the DELTA of `total_token_usage` (a repeated
  event is not new usage). Normalised before pricing: `input` is uncached.
- **Cost is API-equivalent, from `pricing.ts`** (the published pages, dated
  `PRICES_CHECKED`): longest-prefix match that never crosses a version
  (`claude-opus-5-5` is not `claude-opus-5`); unknown, free and `-pro` ids
  are "no price", never $0. Re-check the table when a model ships.
- **Attribution is at query time**, by `matchProjectPath` over the roots the
  renderer sends (`insights-model.ts` › `buildAttribution`: local projects
  and sessions with a folder of their own, never a host project). The index
  keeps raw cwds, so a new project takes its history at once.
- **The index and recorded events live in `<userData>/usage-insights/`**
  (0600 / 0700): `index.json` is a rebuildable cache
  (bump `INDEX_VERSION` on a shape change), `events-<month>.ndjson` is not -
  status changes from `onSessionRowChanged` (one hook: the chat rows pass
  there too), plan windows from `onUsageAccounts`, app start / quit.

- **Attribution prefers the agent session** (`query.ts` › `makeKeyOf`): a
  bucket whose agent session is a double0 session's (the conversation tab
  runs Claude under the session's own id) or is linked to one (`agent`
  events from `agent-links.ts`, which reads the tabs' resume records - main
  never writes them, the agents' hooks do) counts for that session; else the
  deepest root its folder is in. Links and session starts (`base`) live in
  `links-<month>.ndjson`, never cleared by "Clear history".
- **Nothing outside Insights starts the worker before the run's first pass**:
  `insights:glance` (the sidebar cost, the status bar, budgets, the Monday
  summary - `glance-store.ts`) answers null until then. A new surface reads
  the glance, never `insights:query`.
- **Outcomes count from a recorded start**: a new session's worktree HEAD is
  noted (`base`) when its row first shows within 10 min of creation; older
  sessions read unknown, never zero. Open requests come from the merge
  request integration, cached 5 min per folder; merged ones are not counted.
- **A demo instance reads only `DOUBLE0_DEMO_AGENT_HOME`** (`sources.ts` ›
  `demoSources`): a demo instance runs on a real account, whose home
  holds their real agent logs - without the variable it reads nothing.
- **Settings › General › Usage insights turns all of it off** (decided
  2026-12-07): the `insights` field of `double0-builtin-tools` (CARRIED),
  mirrored to main with the browser / device switches. Unlike those it
  applies LIVE: main's `startInsightsWhileOn` stops the worker, the
  recording and the passes on the change and answers `insights:*` with
  `INSIGHTS_OFF` (status calls null) - never an unregistered channel, a
  window still asks; the renderer's surfaces read `useInsightsEnabled()`
  and the glance store drops its answer. A new insights surface checks it.
- **Budgets and their alerts are machine-local** (`double0-insights-budgets`,
  `double0-insights-alerts`): the spend is this computer's logs. Alerts and
  the summary are said once per week, the memory written before the notice
  (windows share it); a project window never says them.

## Session alerts (OS notifications and sounds)

- **Where it lives**: `src/` hands every status change to
  `RendererExtension.alerts` (`pro/renderer/notifications/alerts-slot.ts`); the
  decision (needs-input / finished, the watched session hushed, the 4 s
  cooldown), the Web Audio sounds and the HTML5 fallback live in
  `notifications.ts`, the store (`double0-notifications`, CARRIED) in
  `notifications/settings.ts`. Main's `notify:*` handlers are
  `pro/main/notify/notify.ts`. Never put a renderer `Notification` fallback in
  `src/`: on Windows / Linux it shows real banners.
- **Notifications**: Electron ≥ 42 is required on macOS 26 (the legacy
  delivery path is gone) and the posting app must carry a stable code
  signature (see `dev-app-icon.sh`). When "nothing appears" for ANY app,
  check `/usr/bin/log show --predicate 'process == "donotdisturbd"'` first -
  a screen-capture app (AltTab) marks the display "shared" and macOS swallows
  every banner. `notify.ts` retains `Notification` objects in a `live` Set
  until click/close (GC nulls the native delegate and clicks die); banners
  shown while the app is frontmost never emit `click` (Electron/macOS, WAI).

## Chat sessions (ACP agents)

- **A second session runtime**: `agent_sessions.runtime = 'acp'` (null =
  terminal session, every pre-existing row). `start_command` then holds the
  ACP launch command (run through `sh -c`, so env prefixes work); the primary
  tab is `{ kind: 'chat' }` with NO `ptyId`, so every terminal path (keyed off
  `ptyId`) skips it, and `removeTab` refuses to close it. "+" tabs are plain
  shells: `sessionTerminalCommand` (templates.ts) returns nothing for a chat
  session - never let its start command reach a terminal (an ACP agent on a
  tty just waits for JSON-RPC).
- **Main owns the agent** (`pro/main/agent-chat/`, started by `start-chats.ts` as `MainExtension.chats` - main asks back only what its quit, Stop all and startup sweep need, `main/chats.ts`): `AcpChat` per session
  (process + `@agentclientprotocol/sdk` client), `acp-translate.ts` (ACP
  updates → AG-UI chunks + `double0.*` CUSTOM events), `chat-log.ts`
  (`<userData>/agent-chats/<sid>/chunks.jsonl` + `meta.json` with the ACP
  session id for resume), `chat-ipc.ts` (`chat:*`, command + cwd read from the
  ROW, never from the caller). Main writes the session status
  (`chat-session-row.ts`); the renderer's `applyStatus` skips `runtime ===
'acp'` rows.
- **Where agents run**: in the session daemon when terminals do
  (`chat-host.ts` there, `--chat-root`), else in main - `chat-backend.ts`
  decides via `TerminalBackend.chatChannel()`. Chat calls go ONLY to the
  daemon of the app's own build (no protocol bump - never ask an older
  build's daemon, it would leave the call unanswered); an older daemon with
  chats (`welcome.chats`) gets the `chatStopAll` cast. Agents get main's env
  with every launch (`chat-env.ts`), never the daemon's. Idle exit counts
  running agents; startup `reconcileChatStatuses` runs after the terminal
  sweep (which knows only terminals).
- A chat session's row status is main's `combineStatus(agent, terminal tabs)`:
  the renderer's terminal observer still runs for its "+" tabs but
  `applyStatus` sends the verdict to `chat:terminalStatus` instead of writing.
  Launch reconcile (`chat-away.ts`) marks what finished / waits while the app
  was closed; the main window alerts it once (`chat:awayReport`).
- Never put platform shell syntax in a chat command by hand: `registry-model.ts`
  quotes per platform (`quoteFor`), `launch-env.ts` applies `NAME=value`
  prefixes on Windows (cmd.exe does not).
- Deleting a session forgets its chat in MAIN (`onSessionRowDeleted` in
  `db/ipc.ts`, cascades included) - never from a renderer, which cannot tell
  "deleted" from "not visible to this user".
- **Renderer** replays the log through TanStack AI's `StreamProcessor`
  (`pro/renderer/chat/chat-store.ts`) + `pro/main/agent-chat/chat-state.ts` (pure, shared)
  for tools / plan / modes / config / permissions. Markdown is TanStack's
  `TextPart` (`@tanstack/ai-react/ui` - mapped in `tsconfig.web.json` `paths`
  because the toolkit's `moduleResolution: node` can't see subpath exports).
- **TanStack AI StreamProcessor pitfalls (0.64, found live)**: a turn that
  opens with a tool call lands in the PREVIOUS assistant message unless the
  turn's assistant message is started first (`ensureAssistant`); after a
  `RUN_ERROR` the NEXT user message is filed as assistant - failed turns end
  with `double0.error` + `RUN_FINISHED` (finishReason null), never
  `RUN_ERROR`. Both have regression tests in `acp-translate.test.ts`.
- **A tool card's output picks its view in `pro/renderer/chat/tool-output.ts`**
  (pure): a unified diff anywhere in it (`git diff` / `git show` / `diff -u`)
  renders per file as a highlighted diff, a Read - or a command running a
  file printer (`cat`, `sed`, `head`…) over paths of one language - as
  highlighted code with the line numbers split off, all else plain. Every
  code surface of a card uses `.chat-code` (system monospace), never
  `font-mono`: a chosen app font re-points `--font-mono` to itself.
- **The chat lets go of the bottom on the user's gesture, not its position**
  (`chat-scroll.ts` › `stickAfterScroll`, 2026-12-04): judged only by "within
  48 px of the bottom", a trackpad's first pixels up stayed stuck and the
  next re-render or resize snapped the list back - the user could not scroll
  up at all. A wheel / key / scrollbar scroll upward unsticks at once, and
  the stick ref changes with the decision, never at the next render.
- `pro/main/agent-chat/test-agent.ts` is a scripted in-process ACP agent over the
  real SDK - drive `AcpChat` / `chat:*` with it instead of mocking the SDK.
- **Claude chat over the CLI**: a
  terminal tab's own `claude`, shown as a chat (`Tab.view: 'chat'`, toggled
  from the tab menu / chat header) - NOT an ACP session (runtime stays null).
  Main tails the transcript the SessionStart hook recorded
  (`<record>.transcript`, `claude-cli-chat.ts` + pure `claude-transcript.ts`),
  types prompts into the pty, answers the PermissionRequest hook through
  `<record>.ask/<pid>.req|.ans`. Chunks share `chat:chunks` under
  `cli:<ptyId>`; `chatActions` route by that prefix. The transcript format is
  Claude's internal one: read leniently, verify changes against a live CLI.
  The CLI ignores a hook's answer to ExitPlanMode: plan approval and the
  permission mode go through the TUI itself - main keeps a headless copy of
  each Claude terminal's screen (`screen-mirror.ts`, fed by terminal.ts from
  adopt snapshots + live data + resizes, only once a 6790 marker shows),
  reads it (`claude-screen.ts`, pure - both in core's `main/agent-screen/`,
  since session status reads them too) and presses keys. Everything a client
  needs is chat state (`double0.modes`, plan options) or a `cliChat:*`
  action - never read a window's xterm for it (mobile-ready).
  A dialog NO hook reports (new MCP servers, the folder's trust) is read off
  the same screen copy (`parseScreenDialog`: key hint as the last row + a
  `❯` choice above it), shown as a card after 900 ms with no hook request
  open, and blocks `prompt` - Enter on the MCP list enables every ticked
  server (2026-11-04). Shown before the first marker too (a trust dialog:
  the foreground program runs, no hook has fired). The chat reads it with
  `{ any: true }` (2026-11-09): a slash command's picker too (`/model`,
  `/resume`, `/mcp` - the hint row at the bottom and a `▔` rule above it;
  a search box's edges inside are no rule), its numbered choices and the
  keys its hint names, which the card presses through `cliChat:dialogKey` -
  main re-reads the screen at every press and sends only a key that dialog
  takes (`dialogKeyInput`), never bytes from the window. The card takes
  focus when it opens (never out of a draft being typed) and maps keys with
  `dialogKeyFor` - only ones the dialog offers, never a Cmd / Alt combo -
  sending them one after another in order. No lag (2026-11-09): a picker
  under the `▔` rule (`ScreenDialog.picker`) skips the 900 ms settle meant
  for permission dialogs, a `/command` typed from the chat watches the
  screen copy until its picker draws, and a key answers only after its
  repaint is published (`afterRepaint`) - never the next 400 ms poll. Those
  waits count steps, never `Date.now()` (a test's held clock hung them).
  A queued row's click takes the queue back to edit (`cliChat:editQueue`):
  Claude's own ↑ in its empty box pulls EVERY queued prompt in, then
  Ctrl+U until `promptBox` reads it empty (2.1.319, probed); only while the
  box shows its "Press up to edit queued messages" placeholder - a draft
  typed in the terminal is never touched - and the text is the transcript's
  queue, never read off the screen. Claude queues its own hand-backs there
  too (`<task-notification>`, `<agent-message>`): tracked for `dequeue`,
  never listed as QUEUED (`queued()`). Background work (background agents,
  `run_in_background` / timed-out commands, monitors, MCP tools moved to the
  background) is read off the transcript too, never the screen
  (`background-tasks.ts`, `double0.background` = the whole list, the strip
  above the composer): a start is a tool result naming the task
  (`backgroundTaskId`, `agentId` + `isAsync`, `taskId`, `resumedAgentId`,
  "moved to the background as task"), an end a `<task-notification>` WITH a
  `<status>` (a Monitor event has none; an agent "still running" its own
  background work goes on) - a `user` entry, or a `queued_command`
  attachment of origin `task-notification` when it landed mid-turn (most
  of them on 2.1.321: skipped, finished agents stayed listed), TaskStop / KillShell, or a new process - the
  `SessionStart:startup|resume` hook entry - since a killed command leaves
  no notification. `double0.exit` clears it. Session status
  keeps the strict read. Session status gets the
  same read in main (`screen-dialog-watch.ts`, over terminal.ts' mirrors):
  while the agent status is idle / unknown it puts `needs-input` (the
  dialog's title as payload) into the window's stream, then `ready` (or
  `ended` with no Claude behind it) when the dialog goes - injected, never
  in the ring, so a reload mid-dialog reads idle until the next output.
  It runs beside its terminal in this build's session daemon when the daemon
  holds the tab (`cli-chat-host.ts`, the `cli*` ops, `CliChatRouter` in main
  picks), else in main. The daemon's `cliOpen` answers the history's first
  page and its length; `CliChatRouter.open` pages the rest with `cliHistory`
  before answering the window - never a reply's tail as chat events: main
  sends every chat event to every window, and a view already showing the
  chat applied that tail again (same message ids - the newest prompt read
  twice in one bubble, 2026-11-09). **A terminal chat's chunks carry their
  place** (`chat-state.ts` › `ChatChunkAt`): every conversation (each
  start-over, `/clear` included) opens with a `double0.epoch` chunk, every
  live batch names its epoch and offset (`at`, kept through `fitChatEvent`'s
  splits and every relay), and the store applies a batch only past what the
  view holds (`placeLiveChunks`) - never a log-and-live merge by content.
  `CliChatRouter` follows a tab on ONE side (`place`): a tab opened before
  its spawn was routed got main's watcher, a later open the daemon's, and
  both streamed it - `/clear` read `/clear/clear` (2026-11-09). A screen copy must know the terminal's size before
  its first chunk (80x24 garbles a wider frame). It parses through the
  core's sync `writeSync`, never `term.write`: xterm's own write parses on a
  timer, where a parser fault is an uncaught exception in main and stalls
  that queue for good (v0.6.3) - a fault now rebuilds
  the copy from its tail (`screen-mirror.test.ts` fails if an upgrade drops
  `writeSync`).
- **Codex chat over ACP = API key only** (`agent-keys.ts`): a ChatGPT
  login is not offered for it. The launch gets the stored key and an isolated `CODEX_HOME` - never route the
  user's `auth.json` into a chat. Claude through the Agent SDK is withheld
  (`isWithheldAgent`).
- **Codex chat over the CLI**: the
  same follower as Claude's (`claude-cli-chat.ts`) over a tab's own `codex` -
  the user's login, no key. Which CLI runs comes from the tab's usage
  capture each poll (a live Codex pid → Codex, a Claude capture → Claude,
  else unchanged). Codex's record is `<userData>/codex-sessions/<tab>`
  (`DOUBLE0_CODEX_SESSION_FILE`), NEVER the Claude record. The rollout is
  read by `codex-rollout.ts` (pure; both `legacy` and `paginated` history
  modes). Codex fires SessionStart at the first prompt and shows no dialog
  of its own while a PermissionRequest hook waits - the card's "More
  options in the terminal" withdraws the request so it does. Built from the
  0.160.0 source, unverified against a live Codex; our hooks need the
  user's trust (`/hooks`).

## Browser tabs

- **The browser and the device tab can be turned off** (Settings › General ›
  Workspace › Built-in browser / Device tab - a `workspaceRows` row since
  2026-12-01, user ask; `pro/renderer/builtin-tools/`, key
  `double0-builtin-tools`, CARRIED; decided 2026-12-01). A window reads the
  switches ONCE at boot (`bootBuiltinTools`) and `pro/renderer/index.ts`
  leaves the `browser` slot / the device `tabKinds` out - the slots are fixed
  for a window's life (their hooks run on every render), so a change offers
  Reload now, never a live swap. Off, core's own fallbacks apply: links go
  through `window.open` to the system browser, a saved tab shows the
  placeholder with `unavailableTab`'s words. Main gets the switches mirrored
  (`builtinTools:set`, persisted in
  `<userData>/builtin-tools.json`): `D0Server.turnedOff` refuses
  `d0 browser` / `d0 device` and the detected run rows stop targeting a device.

- **A browser tab is a `<webview>` on `persist:double0-browser`**, never the
  default session (its CSP and request handlers are the app's). Every attach
  is vetted in main (core's `browser/guard.ts` › `vetWebviewAttach`, wired by
  `browser/webview-host.ts` - the editor's preview is a webview too; fails closed:
  partition, src scheme, no preload, sandboxed); `webviewTag: true` and
  `frame-src http: https: d0-preview:` in both CSPs exist only for it. Every
  `browser:*` IPC names the guest id and main checks the guest is a webview
  attached to the CALLING window (`ownGuest`). Anything a page can trigger
  in a loop is bounded (popups → tabs `rateLimit`, ⇧-click pick chains).
- **A webview's methods throw synchronously before its first `dom-ready`**
  (`loadURL`, `reload`, `goBack`, `stop` - a `.catch()` on `loadURL` never
  sees it): go through `pro/renderer/browser/webview-calls.ts` (`loadInto` sets `src`
  until ready; `guestCall` drops early calls).
- **Never move a webview in the DOM** - it destroys the page. `BrowserPage`
  appends it imperatively into a host div that keeps its tree position for
  the tab's life; device mode only restyles that host (CSS `scale()` - device
  emulation's own `scale` does nothing for a guest). Hidden tabs are
  `visibility: hidden` (layer), never `display: none` (no paint, no size).
  A remount (HMR included) must start a fresh webview: the old one left with
  its host.
- **Page zoom** (`browser-zoom-control.tsx`, floating over the page -
  bottom-right by default, dragged by its grip over a layer that covers the
  webview, never in the toolbar, where a narrow pane pushed controls out of
  view; `pro/renderer/browser/zoom.ts` steps + clamp) goes through
  main's `browser:zoom`, never the webview's own `setZoomFactor`: Chromium
  zooms per origin, so main re-applies the tab's level on `did-navigate`, and
  `guestZoom` (emulation scale x page zoom) is what pick crops and
  `d0 browser screenshot` scale element rects by. Renderer overlays scale by
  the same product (`overlayScale`). The keys stay the app menu's (⌘+ / ⌘-
  zoom the whole window).
- **A page swallows the pointer**: tab drags and divider drags pass over
  pages via `body:has([data-tab-dragging])` / `[data-resize-handle-state=drag]`
  in globals.css. **And the keyboard**: main's `before-input-event` hands
  primary-modifier combos back (`isAppShortcut` - copy/paste/undo stay in the
  page; ⇧⌘Arrow does not - it is the focus walk); the layer replays them as a synthetic keydown on `window`, except
  ⌘R / ⌘L / ⌥⌘I, which act on that tab. CDP key events sent to the HOST page
  never reach a focused guest - drive a guest's keys through its own target.
- **Picks**: the picker runs in the page's main world (`picker-script.ts`,
  the page can tamper), so main re-sanitises (`element.ts` › `sanitizePick`:
  attribute allowlist, field values never, secrets masked, URLs stripped of
  query and hash). Rects are page pixels - map through `screenRect`
  (visual-viewport zoom of mobile pages) before cropping or placing UI.
  React 19's `_debugStack` frame is resolved through the dev server's
  source map in main, same origin only.
- **Dev servers** (`pro/main/browser/servers.ts`, fed through core's
  `terminal.ts` › `addTerminalTap` - every routed chunk, each adopt replay,
  the end): every chunk goes to `ServerDetector` (ANSI
  stripped, 512-char tail for split URLs, loopback hosts only) and pushes
  `terminal:servers`; the zsh `done` mark (6791) clears a terminal's servers,
  so a URL printed by a program that already exited never shows a chip. The
  adopt replay is scanned once per terminal (`replayScanned`), and output of
  a terminal main does not route is neither mirrored nor scanned.
  **Printed is not running** (`server-check.ts`, 2026-11-13): an agent's
  reply quoting `http://127.0.0.1:9` raised "Dev server ready" over a Claude
  tab. A LOCAL terminal's URL reaches a window only once its port takes a
  TCP connect (startup probes over ~15 s, then a 30 s sweep that also hides
  a server refused twice in a row - an agent's background server never
  prints `done`) and its listener is not in ANOTHER terminal's process tree
  (`server-owner.ts`: `lsof` / `ss` + one `ps`, walked up to the shell pids
  `TerminalSummary.pid` carries; anything it cannot see - Windows, Docker's
  proxy, an older daemon without pids - counts as fine). Remote terminals
  are announced as printed, as before.
- **A webview's capture is never larger than its box on screen**
  (2026-11-24): `capturePage` under device emulation hands back the pane's
  pixels, and a debugger `Emulation.setDeviceMetricsOverride` (with or
  without `captureBeyondViewport`) hands back the pane's pixels TILED over
  the asked size while `innerWidth` claims the new one. So `d0 browser
screenshot --full / --width / --height / --scale` renders the tab's URL in
  a hidden offscreen window on the browser partition
  (`pro/main/browser/offscreen-shot.ts`) - a fresh load, without what was
  typed or opened in the tab; a plain `screenshot` stays the pane's. Such a
  window is CLOSED, never `destroy()`ed: destroying an offscreen window made
  the next one's load fail (ERR_FAILED) and then crashed the process with
  SIGTRAP (Electron 45.3.1). Capture only after two animation frames - right
  after `loadURL` it answers `UnknownVizError`.
- **`d0 browser …`** (phase 3, `pro/main/browser/agent-*.ts`, started by
  `start-browser.ts` as `MainExtension.browser`, which hands terminal.ts its
  `d0` through `setTerminalD0`): every terminal's
  env carries `DOUBLE0_BROWSER_SOCKET` and `DOUBLE0_BROWSER_TOKEN` (HMAC of
  the pty id, stable across restarts) and has `d0` first on PATH (a launcher
  in the private agent-files folder running `d0-cli.js` with the app binary
  as Node). Main answers on the socket for the session of that terminal,
  asking the window that shows it (`browser:agentRequest` / `agentReply`).
  Rules learned driving it: act only on a tab shown in its pane (`showTab`,
  never `setActiveTab` - that moves the active pane and the keyboard), give
  the keyboard back RIGHT AFTER a debugger click's / key press's input events
  (`lendKeyboard` + the driver's `inputSent`), never once the page settled -
  the user typing in the terminal lost keys into the page for seconds per
  click (2026-11-09), set field values through the
  element (focus-free), never return field values. Probed on Electron 43: a
  CDP mouse press on the guest always moves the WINDOW's focus onto the
  `<webview>`; CDP key events and `insertText` go to whatever holds the
  window's focus - with the terminal focused they land in the terminal, so a
  key press needs the page focused in the window; an in-page `el.focus()`
  moves nothing. **Never `guest.focus()` for that** (2026-11-13): for a
  webview Electron 45's `webContents.focus()` focuses nothing in the page -
  on macOS / Linux it is only `owner_window()->Focus(true)`
  (`activateIgnoringOtherApps:NO` + `makeKeyAndOrderFront`): the window turns
  key and comes in front of the app's other windows, and the app asks to be
  activated (macOS 26 refused that with another app in front in 5 of 6
  probes, so it was not what took the user out of other apps - see the next
  rule). The WINDOW focuses the tab's `<webview>` element instead
  (`lendKeyboard(…, tabId)` → the `focus` ask's `tabId` →
  `BrowserTabController.focusPage`): keys reach the page with the app in the
  background or another window key. No agent command may call `focus()` /
  `show()` on a guest, a window or its webContents - both test files fail
  on one. **What did bring the app in front of other apps** (2026-11-13,
  measured with `lsappinfo front` on an isolated instance, main's calls
  logged over `--inspect`): core's `win.on('ready-to-show', () => win.show())`.
  Electron 45 repeats a GUEST's `ready-to-show` on the window that owns it,
  at every page's first non-empty layout, and `show()` is
  `activateIgnoringOtherApps:YES` - so `open`, `navigate`, `reload`, a link
  the page followed, and the first command (`snapshot`, `screenshot`) that
  reads a page loaded while the window was covered each activated the app.
  The window is shown once now (`main/window-show.ts`); click / press / fill
  never activated. `Emulation.setFocusEmulationEnabled` (on in
  `ready()`, off with the paint window - it keeps a page awake) keeps the
  page focused with no blur when the keyboard goes back; a debugger detach
  (DevTools on the guest) drops it, so the flag resets on `detach`. The next
  `save` cancels the last restore's late checks - one firing inside a key
  press's borrow sent its keys to the terminal. Other origins ask in the
  tab (`confirm`, 2 min → no); a Take over refuses the tab's commands. A
  covered window stops painting and drops CDP mouse input: the driven tab
  runs unthrottled while the agent works (`keepPainting`).
  Agents learn of it at launch: Claude via the injected settings (allow
  rule + a SessionStart hook printing `d0-instructions.md`), Codex via a
  `developer_instructions` override; chat agents get a `chat:<session>`
  token (`chatSessionWindows` picks the window that answers).

## `d0` beyond the browser

- **One socket, one token, the browser's env names** (`DOUBLE0_BROWSER_*`,
  the `d0-browser\0` HMAC label, `browser.sock`): live daemon terminals keep
  the env they were spawned with - never rename them. The socket and secret
  live in `pro/main/d0/d0-main.ts`; `d0-server.ts` dispatches by the
  request's `ns` (none = `browser`, so the client sends browser requests
  WITHOUT `ns` and folds `--` args into `args` - an older app still answers).
- **Every namespace and verb is in `d0-registry.ts`** (help, instructions,
  Claude's allow rules); `d0-surface.test.ts` fails on one the plan's Per
  command table lacks. A verb that runs code the agent can shape (supplied
  text, or a saved command whose script it may have edited - `run`) or that
  takes a user's row away (`remove`) is never `allow`ed, and a namespace past
  the browser gets per-verb allow rules. Each build's `d0` launcher lives in
  its own content-named folder (`d0-files.ts`) - never one shared `d0`.
- **The row is the fact**: `d0-caller.ts` reads the session and project rows;
  a window's `resolve` answer is only a hint, a relayed request reaches only
  its host's projects and a local token never a host project. Switches
  (`project_agent_tools`) are read in main per request.
- **Data writes happen in main** (`actions/`, broadcast like an IPC write),
  attributed (`addedBy = agent:<sid>`); `d0 commands run` refuses a row an
  agent added until the user keeps it. Undo / Keep are gated IPC
  (`agentTools`), never the socket.
- **A `d0` verb never moves the keyboard or the active pane**:
  no `show()` / `focus()` in main or the bridge
  (`d0-no-focus.test.ts`), and what it opens goes through
  `pro/renderer/d0/d0-placement.ts` - a file in a pane that is neither the
  agent's nor the active one (else a new split), a tab behind the agent's
  terminal - with the active pane put back in the same batch; a line is
  revealed with `focus: false`. Agent text run in a tab is a one-shot
  command, asked once per session unless it is a saved command the user
  owns - in a `choiceDialog` with `focusCancel` and the command as
  `literal`, refused outright when it carries a control or invisible
  character; `d0 tab output` reads only the rings of tabs that session
  opened.
- **`d0 tasks` works the LOCAL board only**: the
  board's seed, pick and ticket number live in `pro/main/tasks/board-model.ts`,
  which the Tasks provider and main both use - never a second copy. Numbers
  have no unique constraint: main numbers inside the project's write queue
  and re-reads after its insert; a window's card landing later can still
  share a number (accepted). Agent text a user reads later (a card's title
  and description, a tab's command, a saved command and its name) is
  refused, not cleaned, through ONE checker by Unicode property
  (`d0-text.ts` › `hasHidden`) - never a hand-listed range again (one let
  the invisible Tags block through). `d0 tasks list` never reads an agent's
  description back to agents.
  A `d0` move never archives a session (the board's Done drag does), and a
  session started from a card an agent added asks first with its text shown
  as written - the card is the next agent's prompt.
- **`d0 session` is tier 4**: the project's Start
  sessions switch is off by default; `new` / `send` ask EVERY time (no
  "for this session" memory, relayed or not) with the agent's text as
  `literal` and `focusCancel`, and a No holds that caller off for 60 s. A
  session `d0` started may not start or prompt sessions: `session_spawns`
  is main's alone (never on the DB bridge) and is written BEFORE the launch
  under the id main chose - its agent starts at once. The launch goes
  through `launchSession` with `reportError` (no dialog for an agent's
  request) and never navigates; a prompt goes through `sendTextToAgent`,
  never while the target works or waits, nor while the user typed into its
  agent in the last 10 s. A window's `d0` questions queue - never stack.
  One tier 4 request per caller at a time, its checks read INSIDE that slot;
  every wait on the user is capped by the time left (`HandlerContext.left`);
  the launch / prompt goes to ONE window (`d0-asks.ts`), never on to another
  after a timeout. Agent text that becomes another agent's input is refused
  when it starts with `-` / `/` / `!` / `#`. `wait` is the client's loop,
  40 s a request; a settled status counts only after the session was seen
  working since the kick. These are guards, not a boundary: any process of
  the user can mint a terminal's token.
- **Automations are the user's** (
  `pro/main/automations/`): rules live in `project_automations`, written in
  Settings › Automations only - no `d0` verb, handler or action touches the
  table (`d0-surface.test.ts`). Only the allowed pairs run
  (`rules-model.ts` › `ALLOWED_ACTIONS`, every row read again by main): a
  saved command the user owns, read when the rule fires
  (`runnableCommandById` - never an agent's unkept row), a notice in
  double0's words, the ship flow's CI log over `readJobLog` +
  `formatFailedJobsPrompt` + `sendTextToAgent`. Guards: one firing per
  transition (a first sight is a baseline), 3 an hour per rule and session
  (carried over a restart from the log), never from a turn the rule's own
  send started, a run or send asked of ONE window and never again after a
  timeout. With no window showing the session main starts the dock's shell
  itself through core's `startUnownedTerminal` (ownerless, adopted by the
  dock's view with a replay) - never for a host that is not connected (it
  would park, or wake a host the user disconnected); its ownerless shells
  end with the session (`endUnownedSessionShells`). A status main puts back
  itself (the stale-session sweep, the chat launch reconcile) is broadcast
  with `{ reset: true }` and is the engine's new baseline, never a finished
  turn; so is a turn that ends as one of the session's terminals does. A CI
  rule skips a fork's run (`PipelineSummary.fromFork`) and a run of another
  sha than the folder's HEAD / upstream. Imported rules come in off. Rules
  fire only while a window writes the statuses (and a CI rule only while a
  window's feed runs) - say so, never add a poll of their own.

## Changes tool window, integrations, Pipelines and Jira

- **The seeded demo's GitHub mock** (`pro/main/demo-github.ts`): an
  unpackaged `DOUBLE0_DEMO=1` instance started with
  `DOUBLE0_DEMO_GITHUB=http://127.0.0.1:<port>` (a local mock)
  sends the GitHub REST, GraphQL and Pipelines calls
  there and maps `<mock>/<owner>/<repo>.git` remotes to the repo. The URL
  must be plain http on loopback or it is ignored; the seeder stores the
  token as `plain:<token>` (no keychain), and a real encrypted token in a
  demo profile is refused, never decrypted or sent to the mock. Clone URLs
  (hosting-repos) and web links stay on github.com. Packaged builds never
  read it.
- **Commit message drafts run the user's own Claude Code**
  (`pro/main/ship/`, 2026-11-23): one headless
  `claude -p --tools "" --no-session-persistence --setting-sources ""
--strict-mcp-config --output-format json`, prompt on stdin, from a temp
  folder (never the repo - its CLAUDE.md and settings would load), with
  `DOUBLE0_STATUS_OWNER=draft` so the shims exec the plain CLI and no marker
  reaches a terminal. It runs where the repo lives (`runtimeFor`) under the
  session agent's Claude login (`claudeAccountOfPtys`, only on that login's
  machine), else the login used last on that machine (`latestClaudeAccount`)
  - never the app's own env alone: its unset default had been signed out for
    days under a `CLAUDE_CONFIG_DIR` alias user ("OAuth session expired",
    2026-11-24); a signed-out answer names the login - never a backend of ours, never `--bare` (API key only, no
    OAuth). The model is one validated argv element. After a Claude Code
    update run `node pro/scripts/probe-claude-draft.mjs` (`--help-only` makes
    no API call): it bundles the app's own argv, prompt and readers, checks
    each flag against `--help`, makes one draft from the temp folder the app
    uses and fails on a saved session (an empty `memory/` folder for that
    folder is the CLI's own and expected). A draft lands only in an
    empty box; over typed text it waits as "Use draft". OpenCode is out until a
    tool-less run answers: with its tools on a run read ~146k tokens, and
    turning them off hung (1.19.5).
    The session drawer's box (`drawer-commit-bar.tsx`) commits EVERY listed
    change and its Draft passes `all: true` (untracked files read as new-file
    patches); its push publishes an upstream-less branch to `tagRemote`
    itself - the first-push prompt is the Changes graph's, not on screen there.
    `ship:draftStatus` (`which claude` where the repo lives, 15 s per machine,
    a host away never remembered) dims both Draft buttons with the reason
    before a click (`aria-disabled`, never `disabled`: a disabled button shows
    no tooltip); `description: false` in Settings asks for the summary alone.
    New requests are created in the app (`mergeRequests:create`, REST, the
    context re-read in main - never the renderer's); GitLab has no reliable
    draft argument across versions, so a draft is the `Draft: ` title prefix.
    The create dialog pushes the checked-out branch first, like the drawer.
    Merging (`mergeRequests:merge`) always sends the head sha the panel showed
    and main re-reads the request first: a moved head is `EMOVED` with nothing
    sent - never merge commits nobody looked at. No admin bypass, ever.
    Review threads and failed-job logs go to the session's agent through
    `review-store.ts` › `sendTextToAgent` (the review's in-flight flag), framed
    as reviewers' words / CI output, and only while the request's or
    pipeline's branch is the one checked out there. A job log is masked in
    main (`pipelines/job-log.ts`); GitHub's log redirect never gets the token.
- **REMOTE lists remote-tracking refs, never the remote itself**: a branch
  deleted on the remote stays listed until something prunes it. FETCH
  (`fetch --all --prune`) and PULL (`pull --prune`) prune; opening the
  Changes tool runs `git:pruneRemotes` (`git remote prune`, every remote -
  removes stale refs, fetches no commits) and re-reads refs only when
  something went. An unreachable remote is silent. While the tool is open
  the provider also fetches quietly (on open, then every `AUTO_FETCH_MS`,
  3 min; never while the window is hidden or an action runs - no spinner,
  no error banner); the git-dir watcher carries the new refs into the graph
  and PULL's badge (`status.behind`). Every `run()` action awaits a fetch in
  flight first (both write remote refs).
- **Drag-to-merge**: local AND remote branch rows are drag sources; only
  LOCAL rows are drop targets (a remote one never `preventDefault`s its
  dragover). Dropping `origin/x` on `y` switches to `y` and merges the
  remote-tracking ref.
- **Every Changes code surface looks like the diff view** - diff, session
  drawer AND the merge view all apply `useChangesFontStyle()` to the code
  scroller only (never the toolbar) and color rows through
  `pro/renderer/changes/diff-highlight.ts` (`highlightHunk` per hunk side, `highlightLines`
  per whole document) rendered by `changes/token-text.tsx`, deferred behind
  `onMonacoLoaded`. A new code list that skips any of these reads as plain
  app-font text next to a highlighted diff.
- **Diff surfaces re-read on every status tick** (a new snapshot per read,
  even when nothing moved) - keep the parsed diff when the patch comes back
  byte-identical; a fresh parse resets the syntax tokens and the rows blink
  plain while an agent edits other files (drawer + Changes view, 2026-09-19).
- **Opening a diff must not paint plain then restyle** (2026-10-07):
  `diff-highlight.ts` caches colorized sides (`languageId \0 text`, LRU) and
  path languages; `ChangesDiff` colors a reopened file from `peekHunk` on its
  first render and keeps a first-opened file's rows `invisible` until the
  tokens land (`REVEAL_TIMEOUT_MS` cap, never while Monaco is down). A test
  that mocks `diff-highlight` must also stub `cachedDiffLanguage` / `peekHunk`.
- **Unpushed commits** (`pro/renderer/changes/repo-state.ts`):
  the rail's Changes tab shows its green file count, or - only on a clean
  tree, never both (decided 2026-09-25) - the same green dot with no
  number, in the count's corner, while the branch is ahead of its upstream
  (no upstream or detached = no dot; PUSH offers Publish there); the Changes
  repo picker ends each repo row with `● N` files + `↑N` commits (the picked repo from the
  live status, the others read on menu open; Pipelines' picker has none).
  Green, the count's own colour (decided 2026-09-25, after pink,
  neutral, orange and indigo): committing reads as the same work one step
  further, not a new signal. Never `--info`: blue is the finished dot.
- **Never put a full-history walk on the render path**: totals are a separate
  `git:logTotal` behind a refs fingerprint, ahead/behind is deferred
  (`git:refsTrack`), history grows by re-fetching a bigger `--max-count`
  (never `--skip`), and `maybeWriteCommitGraph` writes a commit-graph in the
  background when a read is slow. Watcher events carry `kind: status|history`.
- Provider rules: one git action at a time via a `busyRef` (not a setState
  updater - StrictMode double-invokes and would double-run push/commit); the
  merge view loads once per path (status ticks would nuke picks);
  `git:merge` returns `{ok, conflicts}`; commit-merge uses `MERGE_MSG`
  verbatim.
- **The merge view renders per chunk** (2026-10-15): `PaneChunk` /
  `OutputChunk` are memoized on the chunk's own resolution, output line
  numbers are a CSS counter (an inserted pick renumbers nothing in React),
  `TokenText` is memoized. A pick on a 2000-line file re-rendered every row
  of both panes and the output - a ~200 ms freeze on the first pick (dev
  build), and `sideTaken` per row was quadratic on a long conflict. Never
  map the whole document in `ChangesMerge` itself.
- **History, stash and branch actions**:
  the graph's commit menu offers Cherry-pick only for a commit HEAD does not
  contain and Revert only for one it does (`pro/renderer/changes/history-actions.ts`,
  ancestry walked over the loaded log); Reset opens `reset-dialog.tsx`
  (Mixed every time, the dialog is the confirm). Every history action is off
  while `status.operation` is set; a paused cherry-pick / revert is concluded
  by the ordinary commit (Continue) or `git:abortMerge`. Amend prefills from
  `git:commitMessage` only into an empty box; `status.headPushed` drives its
  force-push warning. A push rejected with `EREJECTED` offers a confirmed
  `--force-with-lease` ONLY when this branch was amended or reset in the app
  since its last push / pull (the provider's `rewritten` set); any other
  rejection says "pull first" - after a fetch the lease no longer protects a
  teammate's commits. In a graph soloed on a branch HEAD is not on, the menu
  asks `git:containsCommit` instead of the ancestry walk; fork MRs
  (`fromFork`) are never revealed or checked out. STASH opens `stash-dialog.tsx`; stash rows (dock and
  graph) share `stash-menu-items.tsx`, always by index.
- **Dock section order** (decided 2026-09-24): LOCAL, REMOTE,
  WORKTREES, MERGE REQUESTS, TASKS, STASHES, TAGS by default; the user drags a
  section by its header (dnd-kit via `useSortableList`, vertical only, a
  click still toggles) and the order lives in `pro/renderer/changes/dock-sections.ts`
  (`double0-changes-sections`, machine-local). Collapsed sections and LOCAL
  folders are remembered PER PROJECT (`pro/renderer/changes/dock-collapse.ts`,
  `double0-changes-collapsed`, machine-local; decided 2026-11-03) -
  never back in the panel's `useState`, which reset on every remount. The MR panel lists the MR's
  own files (`git:mergeBase` → `git:commitFiles(head, base)`, on the
  remote's refs first) and opens each as a commit-kind diff. MERGE REQUESTS: `main/merge-requests/` (one GraphQL query per
  provider, pure mapping in `model.ts`) → `MergeRequestsProvider` (inside
  GitProvider, loads only while Changes is open) → the section + the MR
  panel, which takes the right panel until a graph row is clicked. Words
  (merge request vs pull request, `!` vs `#`) live in
  `pro/renderer/changes/merge-requests-view.ts`. TASKS reads the Tasks/Jira contexts
  (nullable - a torn-off window has neither); its per-project view (source,
  ticked columns, JQL) is `pro/renderer/tasks/changes-view.ts` under
  `double0-changes-tasks-view`, and the chrome keeps the Jira feeds live
  while Changes shows Jira columns (`jiraFeedsLive`).
- **Tags**: "New tag from here…" sits under "New
  branch from here…" in BOTH menus - the graph's commit-row menu (tags that
  sha) and the dock's branch-row menu (tags the branch tip). `git:createTag`
  (`-a -m` when a message is given, lightweight otherwise); the dialog
  pre-checks names with `lib/git/tag-name.ts` (check-ref-format rules + the
  existing tag list) and tag names KEEP their case - only coined branch names
  are lowercased. Creating a tag reveals + selects its commit via
  `revealCommit(name)`, the same chain a dock tag-row click uses.
  The dialog's "Push to ‹remote›" tick (on by default, last choice remembered
  in the machine-local `double0-tag-push`) pushes right after creating; a
  failed push keeps the tag. Tags are never pushed with PUSH: each tag has its own right-click menu
  (`changes/tag-menu-items.tsx`, shared by the dock TAGS rows and the graph's
  tag pills - a pill carries `data-tag`, the row's right-click reads it):
  Push while local-only (`git:pushTag`, full `refs/tags/` ref), Delete
  locally / from the remote (`git:deleteTag`, both confirm). "Pushed" comes
  from `git:remoteTags` (`ls-remote --tags`, a network read the provider makes
  on open and after fetch/pull/push/tag actions, never on the watcher);
  `remoteTags: null` = unknown → no cloud, Push still offered. Pill presence
  = the branch-pill vocabulary (laptop / cloud / hollow dashed = remote-only);
  the model lives in `pro/renderer/changes/refs.ts` (`consolidateRefs` presence,
  `remoteOnlyTagsBySha`, `tagOnRemote`).
- **Git auth plumbing** (`pro/main/integrations/integrations.ts`): PATs are safeStorage-encrypted
  and never reach the renderer; the `GIT_ASKPASS` + `GIT_SSH_COMMAND` scripts
  live in `app.getPath('temp')/double0-git/` because those env vars are
  shell-split and "Application Support" has a space. ssh-config blocks
  (`ssh-config-block.ts`) are PREPENDED - ssh takes the first match, and the
  user's `Host *` 1Password agent line would otherwise win; the marker labels
  are block identity, never rename them. Adding a provider = one `PROVIDERS`
  entry + one `PROVIDER_UIS` entry + a case in each helper script.
  Capabilities are per project but enforced on PATHS (`pro/main/integrations/project-scopes.ts`,
  longest prefix over project dirs AND session worktrees); the
  `integrations:changed` broadcast is debounced 500 ms because
  `agent_sessions` rows flip constantly.
- **Clone a repository**: the
  Changes empty state's button and the dock header's `+`
  (`changes/clone-repo-entry.tsx`, decided by `pro/renderer/changes/clone-repo.ts`; the
  `+` never defaults into the open checkout - `defaultCloneFolder`). The
  renderer NEVER sends a URL - `repos:clone`
  takes provider + repo path + parent + folder name, validates each
  (`hosting-repos/model.ts`) and builds `https://<host>/…` / `git@<host>:…`
  itself, `git clone -- <url> <path>`; `repos:list` follows a `Link` next page
  only on the provider's own API origin (the token rides on it). After a
  clone: the picker caches child repos, so `reload()` before `select(path)`
  with the path main returned; GitProvider re-arms its git watch when
  `status.repo` stops being false (main refuses to watch a non-repo). The
  test clones for real through `GIT_CONFIG_COUNT` `insteadOf`.
- **Folder-of-repos projects**: a
  project folder in no checkout lists its child checkouts
  (`main/child-repos.ts`, one level, dot-folders skipped) - as
  `ProjectScope.repos` with their own remotes, and through `git:childRepos`
  for the view's repo picker. Per-repo ticks live in the store's project map
  under `repoScopeKey` (`<projectId>/<folder>`), layered repo → project →
  account; every path-based gate goes through `scopeOfPath` (project +
  `matchRepo`), so a worktree under `<repo>/.worktree/` keeps the repo's
  ticks. One `useRepoChoice(base, tool, projectFolder, visit)` per tool per view: `changes` feeds
  `GitProvider`, `pipelines` `PipelinesProvider` (never the terminals); each
  lists only what `repoOfferedFor` allows (Pipelines: can show pipelines;
  Changes: Git tick not OFF) and keeps its own pick - Pipelines per folder,
  Changes only for the visit (a session switch returns it to the session's
  own repo; a remembered pick outlived the visit, 2026-09-23). EVERY session of such a
  project gets the pickers: repos are listed from the PROJECT folder
  (`projectFolder` arg), the session's own repo re-pointed at its checkout
  (`offeredRepos`) and picked by default. The Pipelines rail tab is
  project-wide there (any repo qualifies, in every session); the commit
  identity warning resolves the repo from the checkout (`repoScopeFor`).
  Never read `states[scope.provider]` off a project scope - a folder-of-repos
  project has no provider (that crash took down the Changes tool).
  Path boundaries go through `isWithin` (main `pro/main/integrations/project-scopes.ts`, renderer
  `lib/path-within.ts`) - never a bare `startsWith(`${base}/`)`, which
  matches nothing below a repo on Windows.
- Pipelines (GitLab): GraphQL for reads and mutations; `jobPlay`/`jobRetry`
  take `CiProcessableID!`, `jobCancel` takes `CiBuildID!`; socket events are
  invalidation triggers only, polling is the baseline; cable PAT auth is still
  unverified.
- Pipelines (GitHub Actions, `pro/main/pipelines/github.ts`): REST with ETag
  conditional requests (a 304 is free), no realtime - the feed polls 10 s and
  never opens the cable. A run is a row, each job a one-job stage (the bubble
  opens its steps). A finished run's jobs are cached by `id:attempt:updated_at`
  and never re-requested - 30 runs would otherwise cost 30 job calls a tick;
  only unfinished runs re-ask. Jobs can't be canceled singly and a job re-run
  needs the whole run finished. `pipelines:retryFailed` is GitHub's
  rerun-failed-jobs (GitLab maps it to its pipeline retry, which already only
  re-runs failures). A 403 gets the scope hint only for "not accessible" /
  permission wording - GitHub also 403s a run too old to re-run. The
  provider-specific words (Waiting vs Blocked, `#N` vs `!N`, run vs pipeline)
  live in `pro/renderer/pipelines/pipelines-view-model.ts`, never inline in the view.
- Jira: `/rest/api/3/search/jql` is eventually consistent - after a
  transition read the issue back (`jira:issue`) and reconcile until the search
  agrees; the `isReady` gate on the columns live query is load-bearing (the
  MY TASKS seed raced the initial sync and duplicated columns); generated JQL
  fills are order-free and `withDefaultOrder` appends `ORDER BY` at search
  time; live updates are a 45 s delta probe (`changedProbeJql`) + focus
  refresh; the provider test's `jira` stub must mirror the FULL
  `window.api.jira` surface or a missing method becomes a nondeterministic
  unhandled rejection.

## Overview, Commands dock and Tasks

- **Pro's tables live in `pro/main/db/`** (2026-11-06): `schema.ts` (saved commands, the per-project browser
  switches - `project_browser`, keyed by the project's id, no row = the
  defaults - the Tasks board, Jira),
  `tables.ts` (`PRO_TABLES`, the strict row guards - `tables.test.ts` runs
  core's `table-parity.ts` over them), `cascade.ts` (every cascade a delete
  replays into them, `cascade.test.ts` over a real PGlite), registered as
  `MainExtension.db`. The renderer's collections are `pro/renderer/db/
collections.ts`, the export / import sections `pro/renderer/db/transfer.ts`
  (`RendererExtension.dataTransfer`; counts in `result.extension.counts`).
  The migrations stay in core's one history: generate with `pnpm
db:generate`.
- **Overview** (2026-11-01): the fourth exclusive overlay, first on the rail, ⌘9 (the other
  digits are muscle memory). Every non-archived session of every project
  (a project window: its own only), grouped under the LISTED project, waiting
  ones first; pure model in `pro/renderer/overview/overview.ts`, the panel ↔ view
  filter is window memory (`overview-filter.ts`). A card shows 5 rows and
  scrolls - unless one project is picked, then its card shows them all
  (`capGroups`; user decisions). A click closes the Overview and opens the session,
  or raises its window. The rail bubble counts `needs-input` (amber).
- **Commands dock DETECTED tab**:
  `package.json` scripts + `.vscode/tasks.json` tasks, parsed in main
  (`command-detect.ts`, pure) behind `commands:detect`; Gradle run
  configurations, Android app modules and Xcode schemes in
  `command-detect-mobile.ts` (an Android Studio "Android App"
  configuration is never offered - it needs a Gradle sync to name a
  task). Detected shells are
  `commands:<sid>:auto:<key>` - the same prefix every command-shell path keys
  on, so never give them a prefix of their own.
- **Commands dock** is a focus region under the surface (⇧⌘↓ in, ⇧⌘↑ out,
  ⇧⌘←/→ between its `data-focus-part` list and terminal). Search Everywhere
  lists the active session's saved + detected commands (a Commands tab only
  when there are any) and runs one through `pro/renderer/commands/command-run-requests.ts`,
  opening the dock; one already running is only shown, never started twice.
- **Saved commands keep the user's drag order** (`project_commands.sortOrder`,
  2026-12-07; `commands/command-order.ts`): a drop RENUMBERS the project's
  list (never a midpoint - rows from before the column all read 0, ties go
  by `createdAt`), a new row - the dock's or `d0 commands add`'s - goes last.
- **Commands dock** toggles by mount-hidden too (unmount → replay → reads as
  "the command ran again"); Stop kills the shell (`disposePooledTerminal(id, true)`)
  because agents ignore SIGINT; command shells (`commands:<sid>:<cmdId>`)
  travel with a session tear-off.
  A FRESH command shell gets its command as its start command
  (`setOneShotCommand`, typed by main at the first prompt); only a shell
  already open is written to. Never time a `terminal.write` after opening a
  terminal - on a host's login bash it lands before the prompt and shows
  twice.
- **Per-project memory** (board source, last session) is one map key per
  concern (`double0-tasks-source` via `usePersistedState`), because providers
  live in per-session views that remount on switch/eviction.

## Secrets and updates

- **There is no account and nothing is reported**: no sign-in, no analytics,
  no crash reports (decided 2026-12-25). An error stays on the user's computer. A renderer store still checks a reply's shape before
  keeping it, never `if (reply) set(reply)`: a handler answers `{ error }` too,
  and the usage store that kept one took every window down at launch (0.8.4,
  `usage-store.ts` › `isSnapshot`).
- **Token stores** (integrations, Jira, agent keys) check `canKeepSecrets`
  (`pro/main/secure-storage.ts`), never `isEncryptionAvailable()` alone: on
  Linux without a keyring safeStorage may offer `basic_text`, a fixed
  password. Jira's store is `pro/main/encrypted-store.ts`; its file format
  must not change.
- **Updates**: `pro/main/updater/updater.ts` wires
  electron-updater (`autoDownload` off - the user clicks Download; on a
  packaged Mac whose bundle + folder are writable the `restart` install mode
  downloads the `.zip`, Squirrel.Mac stages it and "Restart to update" /
  any quit installs it in place (2026-09-21); everywhere else the installer
  goes to ~/Downloads by hand; `disableDifferentialDownload` stays on) around the
  pure `updater-state.ts` / `update-download.ts` / `releases-feed.ts` /
  `updater-log.ts` (`<logs>/updater.log`). Releases are the public GitHub
  repository's (`provider: github` in electron-builder.yml, baked in as
  `app-update.yml`); each carries `latest-*.yml` and a `releases.json` with its
  notes, and only published, non-prerelease ones are seen. Two error codes
  mean "nothing yet" and read up to date (`isNothingYet`);
  `ERR_UPDATER_LATEST_VERSION_NOT_FOUND` is not one: the library throws it for
  any failed request, offline included (6.8.11, checked against github.com
  2026-12-25). Only an official build has an updater (`app-icon.ts` ›
  `UPDATES_ENABLED`, the preload's `updater.enabled()`);
  `DOUBLE0_DEV_UPDATER=1 pnpm dev` reads `dev-app-update.yml`. **Main is ESM and electron-updater is CommonJS**: the
  namespace `import('electron-updater')` returns has NO named `autoUpdater`
  (a lazy getter on `module.exports`, reachable only as `default.autoUpdater`) -
  `autoUpdaterOf` in `updater.ts` takes either shape and the test mocks the
  real one (`{ default: { get autoUpdater() } }`). A `{ autoUpdater }` mock
  kept the suite green while every 0.1.x-0.2.1 check threw on load, outside
  the try/catch, and hung on "Checking…" forever with nothing in the log
  (2026-09-16). Load failures now end the check as `failed` and are retried.

- **Where the updater's logic lives**: `pro/main/updater/updater-state.ts` (the updater's reducer + installer pick),
  `update-download.ts` (sha512 / save-path helpers), `releases-feed.ts`
  (`releases.json` schema, the release repository's URLs) and `updater-log.ts` (the
  `<logs>/updater.log` writer) - `updater.ts` only wires Electron,
  electron-updater and IPC around them.

## Releases (pro/docs/deploy.md)

- **`app.asar` holds no repo-only file**: electron-builder.yml excludes source
  and notes folders by NAME, so a new top-level file or folder ships unless it
  is listed there and in `scripts/check-app-asar.mjs` › `REPO_ONLY`.
- **`check-app-asar.mjs` runs after every package**: electron-builder < 26.16
  dropped 66 runtime packages under this repo's hoisted pnpm layout (v0.1.0
  crashed on launch), and an all-exclusions `files:` list made it drop the
  remote runtime's pty package. Keep electron-builder ≥ 26.16, the leading
  `'**/*'` and the trailing `'out/main/remote/node_modules/**'`. A required
  peer pnpm installs but nothing lists goes into our own `dependencies`;
  drizzle-orm's unmarked `mssql` peers are made optional in
  `pnpm.packageExtensions`.
- **The pty module compiles on its own OS** (no prebuilt for this Electron):
  never cross-build. Both mac arches build in one run, so `latest-mac.yml`
  lists both. GitHub's runners build every platform, and the Apple secrets live
  in the `release` environment only, given to `sign-mac` alone - a job that
  installs and runs no dependency.
- **electron-builder skips signing and notarization silently** when an identity
  or a key is missing, and the result is "damaged" for every user (v0.1.2):
  `scripts/check-mac-signature.sh` is what proves a mac build shippable.
- **Every build passes `--publish never`**: with the `github` provider, a token
  and a tag electron-builder uploads by itself.
- **Dependency install scripts run from an allowlist** (`package.json` › `pnpm` ›
  `onlyBuiltDependencies`): a new entry is a decision, not a fix.

## Remote sessions - the original design note

- **Remote sessions** (2026-10-30): the session daemon runs ON the host under
  `~/.double0/`, reached through one system `ssh` child per host carrying
  the daemon protocol (`daemon.js connect`) - never the ssh2 library, never
  tmux, never `ssh host git …` per command (Windows ssh has no
  ControlMaster; everything multiplexes in-protocol). Main plans a launch,
  the host materialises it; `projects.hostId` names a project's host and
  every path-keyed handler resolves the host by prefix. Git uses the
  server's own credentials (opt-in agent forward); double0's tokens never
  leave the laptop.
