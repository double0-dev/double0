import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { USAGE_FILE_ENV } from '../../../src/main/claude-status-hooks';
import type { AgentStatusLine } from '../../../src/main/launch-materialize';
import { effectiveStatusLine, type StatusLineConfig } from './agent-usage-model';

/**
 * The plan usage popover's half of an agent launch:
 * the Claude Code status line that records a tab's account and limits, as the
 * core's launch materialiser takes it (`MaterializeDeps.statusLine`). Pure
 * node, never Electron: a remote host's daemon materialises its launches with
 * it too (pro/daemon/remote-serving.ts). Relative imports only - the remote
 * runtime's esbuild resolves nothing else.
 */

/**
 * The status line command Pro injects - how the status bar's plan usage popover
 * learns an account's 5-hour and weekly limits without touching any login:
 * Claude Code hands every status line command its documented status JSON on
 * stdin, `rate_limits` included (subscription logins, after the session's
 * first API response). The script:
 *
 * 1. writes that JSON to the pty's capture file ($DOUBLE0_USAGE_FILE) behind a
 *    small header naming the provider, the `CLAUDE_CONFIG_DIR` this Claude runs
 *    under (empty = unset) and its working directory - the account is the
 *    config dir, and only the running agent knows it: a wrapper may choose it
 *    per conversation (agent-usage-model.ts has the format). Written to a
 *    temp name and renamed, so main never reads half a file.
 * 2. runs the status line the USER configured, with the same stdin - the
 *    trailing newline `$(cat)` strips put back, or a `read` there fails - and
 *    passes its output and exit status through. Ours wins the `statusLine`
 *    slot (`--settings` is the command-line tier), so without this step their
 *    own line would disappear. Which command that is depends on the config dir
 *    Claude runs under, known only here - so main writes a lookup table next
 *    to the capture file (`<file>.statusline`: `<config dir>\t<command file>`
 *    per line) and the script picks its own dir's row. An unseen dir has no
 *    row yet and prints nothing; main adds it when the first capture names it,
 *    and the next refresh shows the user's line. `sh -c`, as Claude itself
 *    runs a status line command on macOS and Linux.
 *
 * Nothing here may break the agent: every failure is silent. Every launch that
 * gets these settings also gets $DOUBLE0_USAGE_FILE (launch-materialize.ts asks
 * `AgentStatusLine.capture` for it), so the
 * no-file exit - which prints nothing, having no table to chain from - is a
 * belt, not a path a real session takes.
 */
export const STATUS_LINE_SCRIPT = `#!/bin/sh
input=$(cat)
file="\${${USAGE_FILE_ENV}:-}"
[ -n "$file" ] || exit 0
( { printf 'double0-usage 1\\nclaude\\n%s\\n%s\\n' "\${CLAUDE_CONFIG_DIR:-}" "$PWD"; printf '%s' "$input"; } > "$file.tmp" && mv -f "$file.tmp" "$file" ) 2>/dev/null
dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
cmd=$(awk -F '\\t' -v d="$dir" '$1 == d { print $2; exit }' "$file.statusline" 2>/dev/null)
[ -n "$cmd" ] && [ -r "$cmd" ] || exit 0
printf '%s\\n' "$input" | sh -c "$(cat "$cmd")"
`;

/**
 * The `statusLine` entry for the injected settings. `padding`,
 * `refreshInterval` and `hideVimModeIndicator` are copied from the user's own
 * status line (`mirror`, the default config dir's) - ours replaces it, and a
 * clock that refreshes every second must keep doing so.
 */
export function claudeStatusLine(
  scriptPath: string,
  mirror: { padding?: number; refreshInterval?: number; hideVimModeIndicator?: boolean } | null,
): object {
  return {
    type: 'command',
    command: `'${scriptPath}'`,
    ...(mirror?.padding !== undefined ? { padding: mirror.padding } : {}),
    ...(mirror?.refreshInterval !== undefined ? { refreshInterval: mirror.refreshInterval } : {}),
    ...(mirror?.hideVimModeIndicator ? { hideVimModeIndicator: true } : {}),
  };
}

/**
 * The layout fields our injected status line copies from the user's own
 * (`claudeStatusLine`): the default config dir's, read once per settings file
 * write - wrappers pointing elsewhere keep their command, just not a different
 * padding or refresh rate.
 */
export function statusLineLayoutOf(configDir: string): StatusLineConfig | null {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'));
  } catch {
    settings = null;
  }
  return effectiveStatusLine([settings]);
}

/**
 * The status line for a launch materialiser, over the machine's capture
 * folder: `capture` prepares the pty's capture file and status line table
 * (agent-usage.ts on this computer, host-usage.ts on a host).
 */
export function usageStatusLine(
  capture: (ptyId: string, cwd: string) => string | null,
): AgentStatusLine {
  return {
    script: STATUS_LINE_SCRIPT,
    entry: (path, configDir) => claudeStatusLine(path, statusLineLayoutOf(configDir)),
    capture,
  };
}
