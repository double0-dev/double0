---
name: verify
description: Drive the double0 renderer end-to-end in headless Chrome against the running electron-vite dev server, with window.api stubbed - for verifying workspace/UI changes without touching the user's live Electron instance.
---

# Verifying client-desktop changes

**Try an automated test first.** Most of what this recipe used to be needed for
is now cheaper as a component test over `src/renderer/src/test-support.tsx`
(`stubApi`/`fakeFs`/`withLayout`) - see `.claude/CLAUDE.md` § Testing. Reach for
the headless-Chrome drive below only when the check genuinely needs the whole
app running: terminal/PTY behavior, multi-window tear-off, or a visual check.

The user usually has `pnpm dev` running (check `pgrep -fl electron-vite`) - and
Claude itself often runs inside a double0 terminal session, so NEVER drive or
kill the live Electron instance. A second Electron instance loses the
single-instance lock and quits. Renderer changes hot-reload into the running
app; main-process changes need the user to restart dev.

## Recipe: headless Chrome against the dev server

1. `npm i playwright-core` in the scratchpad; `chromium.launch({ channel: 'chrome', headless: true })`.
2. `context.addInitScript` a deep-Proxy `window.api` stub BEFORE load. Split
   rules matter (one catch-all breaks guards):
   - `db.list('projects'|'agent_sessions')` → zod-valid fake rows
     (ownerId `00000000-0000-4000-8000-000000000000`, ISO date strings, all
     schema fields - see `lib/collections.ts`); other tables → `[]`
   - names starting `on` → return a sync off-function
   - names starting `list` / ending `Ids` → `Promise.resolve([])`
   - everything else → `Promise.resolve({})`
3. `page.goto('http://localhost:5173/')` - deep links to `/sessions/<id>`
   bounce back to the start screen; navigate like a user instead (click the
   session row text, e.g. `text=drive-session`).
4. The full session workspace mounts: tab strip (`[data-strip-pane]`, tabs are
   `[role="tab"]`), rail, explorer, status bar. Terminals are blank (no PTY
   bridge) but all chrome is drivable. `Meta+w` etc. reach the shortcut
   handler (UA contains "Mac" → mod = meta).
5. Long-press the strip "+" = mouse.down, wait 600ms, expect
   `text=New terminal from…`, then mouse.up and click an item.

Screenshots to the scratchpad; drive script pattern: `drive.mjs` (kept in the
session scratchpad, re-create from this recipe).
