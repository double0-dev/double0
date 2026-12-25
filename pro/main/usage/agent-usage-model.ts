import { basename, dirname, join } from 'node:path';

/**
 * The pure half of the status bar's usage popover (Electron wiring lives in
 * agent-usage.ts): what a usage capture file says, which account it belongs to,
 * how an account is labelled, and how the two data sources turn into the same
 * list of limit windows.
 *
 * Accounts are CONFIG DIRECTORIES, not emails: Claude Code keeps one login per
 * `CLAUDE_CONFIG_DIR` (unset = `~/.claude`) and Codex one per `CODEX_HOME`
 * (unset = `~/.codex`). A wrapper such as `claude-personal` or `claude-work`
 * is just a way to pick one - and a wrapper may pick it at runtime (the dir can
 * depend on which conversation is resumed), so the start command alone never
 * says which account a tab uses. The agent itself reports it:
 *
 * - Claude Code runs the status line command we inject (claude-status-hooks.ts)
 *   with its documented status JSON on stdin, whose `rate_limits` carry the
 *   5-hour and 7-day windows. The script writes that JSON plus its own
 *   `CLAUDE_CONFIG_DIR` to the tab's capture file.
 * - The `codex` PATH shim (claude-shim.ts) writes the tab's `CODEX_HOME` to the
 *   same file before it execs the real CLI, with its own pid - the CLI's, once
 *   it has exec'd - so main can tell when that Codex has exited. Codex's
 *   numbers come from its app server (`account/rateLimits/read`), asked per
 *   CODEX_HOME.
 *
 * Capture file (one per pty, see USAGE_CAPTURE_HEADER):
 *
 *     double0-usage 1
 *     claude | codex
 *     <CLAUDE_CONFIG_DIR / CODEX_HOME as the process saw it - empty when unset>
 *     <the working directory the script ran in>
 *     <Claude: the status line JSON; Codex: the CLI's pid>
 */

export type UsageProvider = 'claude' | 'codex';

/** One quota window, e.g. Claude's 5-hour session or Codex's weekly limit. */
export type UsageWindow = {
  /** Stable per provider: `five_hour`, `seven_day`, `primary`, … */
  id: string;
  label: string;
  /** 0-100 (a spend limit can pass 100). */
  usedPercent: number;
  /** Epoch ms of the next reset, or null when the source did not say. */
  resetsAt: number | null;
};

export type UsageAccount = {
  /**
   * `<provider>:<config dir>` - see `accountKey`; a remote host's accounts
   * carry the machine in front (`machineAccountKey`).
   */
  key: string;
  /**
   * The machine the config dir lives on: a remote host's id,
   * null / absent =
   * this computer. The same path on two machines is two logins.
   */
  hostId?: string | null;
  provider: UsageProvider;
  /** Absolute config dir (`~/.claude-work`, `~/.codex`). */
  dir: string;
  /**
   * Whether the agent ran with the env var SET (even to the default path).
   * Claude Code files an explicit `CLAUDE_CONFIG_DIR` login under a different
   * keychain entry than the unset default (see `accountKey`), so
   * `claude auth status` must be asked with the variable in the same state the
   * agent had it.
   */
  explicitDir: boolean;
  /** Short name shown in the tag: `default`, `work`, `personal`. */
  label: string;
  email: string | null;
  /** Display plan (`Max`, `Plus`), or null when unknown. */
  plan: string | null;
  windows: UsageWindow[];
  /** When `windows` last came from the source (epoch ms), null = never. */
  updatedAt: number | null;
  /** Why the last read failed (`Not signed in`), null when it did not. */
  error: string | null;
};

export type UsageSnapshot = {
  accounts: UsageAccount[];
  /** Pty id → account key, for every pty whose agent has reported in. */
  ptys: Record<string, string>;
};

export const USAGE_CAPTURE_HEADER = 'double0-usage 1';

export type UsageCapture = {
  provider: UsageProvider;
  /** The env var as the agent saw it: '' when it was unset. */
  dirEnv: string;
  cwd: string;
  /** Claude only: the parsed status line JSON, or null when it did not parse. */
  status: unknown;
  /** Codex only: the CLI's pid, or null when the capture did not carry one. */
  pid: number | null;
};

/** Read a capture file. Null for anything that is not one (a partial write, an old format). */
export function parseCapture(text: string): UsageCapture | null {
  const lines = text.split('\n');
  if (lines[0] !== USAGE_CAPTURE_HEADER || lines.length < 4) return null;
  const provider = lines[1];
  if (provider !== 'claude' && provider !== 'codex') return null;
  const body = lines.slice(4).join('\n').trim();
  let status: unknown = null;
  if (provider === 'claude' && body) {
    try {
      status = JSON.parse(body);
    } catch {
      status = null;
    }
  }
  const pid = provider === 'codex' && /^[1-9]\d*$/.test(body) ? Number(body) : null;
  return { provider, dirEnv: lines[2], cwd: lines[3], status, pid };
}

/** The config dir an agent used: its env var (with `~` expanded) or the provider default. */
export function resolveAgentDir(provider: UsageProvider, dirEnv: string, home: string): string {
  const raw = dirEnv.trim();
  if (!raw) return join(home, provider === 'claude' ? '.claude' : '.codex');
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? join(home, raw.slice(2)) : raw;
  // Normalise away a trailing slash so `~/.claude-work/` and `~/.claude-work` are one account.
  return expanded.length > 1 ? expanded.replace(/\/+$/, '') : expanded;
}

/**
 * Whether a login is Claude's default folder reached with CLAUDE_CONFIG_DIR
 * SET. Claude Code names its keychain entry after the variable - a hash of its
 * value when set, no suffix when unset (read off the 2.1.278 binary) - so
 * `CLAUDE_CONFIG_DIR=~/.claude` is a different login from no variable at all,
 * in the very same folder. Every other folder can only be reached with the
 * variable set, so only this one is ever two accounts. Codex keeps its login
 * inside CODEX_HOME: one account per folder.
 */
function isExplicitClaudeDefault(
  provider: UsageProvider,
  dir: string,
  explicitDir: boolean,
  home: string,
): boolean {
  return provider === 'claude' && explicitDir && dir === join(home, '.claude');
}

/** `<provider>:<config dir>`, `#set` added for an explicit `~/.claude` (see `isExplicitClaudeDefault`). */
export function accountKey(
  provider: UsageProvider,
  dir: string,
  explicitDir: boolean,
  home: string,
): string {
  const key = `${provider}:${dir}`;
  return isExplicitClaudeDefault(provider, dir, explicitDir, home) ? `${key}#set` : key;
}

/**
 * An account key with its machine:
 * `host:<hostId>|<provider>:<dir>[#set]` for a remote host,
 * the plain key for this computer. A Mac host may hold the very same
 * `/Users/emmaw/.claude` path as the laptop - two logins, never merged (not
 * even by email).
 */
export function machineAccountKey(hostId: string | null | undefined, key: string): string {
  return hostId ? `host:${hostId}|${key}` : key;
}

/**
 * The tag an account is shown with. The provider's own default dir is
 * `default` - `~/.claude` when Claude reached it with CLAUDE_CONFIG_DIR set,
 * a login of its own; a sibling named after the CLI drops the CLI name
 * (`~/.claude-work` → `work`, `~/.codex_personal` → `personal`); anything else
 * keeps its folder name without the leading dot, or its parent's name when
 * the folder is just `.claude` somewhere else.
 */
export function accountLabel(
  provider: UsageProvider,
  dir: string,
  explicitDir: boolean,
  home: string,
): string {
  const cli = provider === 'claude' ? 'claude' : 'codex';
  if (isExplicitClaudeDefault(provider, dir, explicitDir, home)) return '~/.claude';
  if (dir === join(home, `.${cli}`)) return 'default';
  const name = basename(dir).replace(/^\.+/, '');
  const suffix = name.toLowerCase().startsWith(cli)
    ? name.slice(cli.length).replace(/^[-_.]+/, '')
    : name;
  if (suffix) return suffix;
  return basename(dirname(dir)).replace(/^\.+/, '') || cli;
}

/** `max` → `Max`, `plus` → `Plus`; null for an empty or missing plan. */
export function planLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const plan = raw.trim();
  if (!plan) return null;
  return plan
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Seconds or milliseconds since the epoch → ms (sources disagree; anything below 1e12 is seconds). */
function epochMs(v: unknown): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/** Claude's status line windows, in display order, with the wording of its `/usage` screen. */
const CLAUDE_WINDOWS: Array<{ id: string; label: string }> = [
  { id: 'five_hour', label: 'Current session' },
  { id: 'seven_day', label: 'Week · all models' },
  { id: 'spend_limit', label: 'Spend limit' },
];

/**
 * The windows in a Claude status line payload, or null when it carries no
 * `rate_limits` at all - the field only appears for subscription logins and
 * only after the session's first API response, so "absent" means "no news",
 * never "zero".
 */
export function claudeWindows(status: unknown): UsageWindow[] | null {
  const limits = obj(obj(status)?.rate_limits);
  if (!limits) return null;
  const out: UsageWindow[] = [];
  for (const { id, label } of CLAUDE_WINDOWS) {
    const w = obj(limits[id]);
    const used = num(w?.used_percentage);
    if (!w || used === null) continue;
    out.push({ id, label, usedPercent: used, resetsAt: epochMs(w.resets_at) });
  }
  return out;
}

/**
 * What tells a Claude capture with fresh numbers from a repaint: its limits and
 * the API time the session has spent. Each Claude process reports the limits
 * of ITS OWN last API response, and re-runs the status line on every repaint -
 * an idle tab whose status line refreshes every second keeps writing numbers
 * that may be hours old under a fresh mtime. A capture is news only when this
 * moved since the same tab's previous one.
 */
export function claudeFreshness(status: unknown): string {
  const s = obj(status);
  return JSON.stringify([s?.rate_limits ?? null, num(obj(s?.cost)?.total_api_duration_ms)]);
}

/** `300` → `5h window`, `10080` → `Weekly`, `1440` → `Daily`. */
export function windowLabel(mins: number | null): string {
  if (mins === null || mins <= 0) return 'Limit';
  if (mins === 10080) return 'Weekly';
  if (mins === 1440) return 'Daily';
  if (mins % 1440 === 0) return `${mins / 1440}-day window`;
  if (mins % 60 === 0) return `${mins / 60}h window`;
  return `${mins}m window`;
}

/**
 * The windows in a Codex app-server `account/rateLimits/read` result. Uses the
 * backward-compatible single-bucket `rateLimits` view (the `codex` bucket);
 * either window may be null - the service has been seen returning only the
 * weekly one - and each is labelled from its own duration rather than assumed.
 */
export function codexWindows(result: unknown): UsageWindow[] {
  const limits = obj(obj(result)?.rateLimits);
  if (!limits) return [];
  const out: UsageWindow[] = [];
  for (const id of ['primary', 'secondary'] as const) {
    const w = obj(limits[id]);
    const used = num(w?.usedPercent);
    if (!w || used === null) continue;
    out.push({
      id,
      label: windowLabel(num(w.windowDurationMins)),
      usedPercent: used,
      resetsAt: epochMs(w.resetsAt),
    });
  }
  return out;
}

/** What `account/read` says about a Codex login. */
export type CodexAccountInfo =
  { ok: true; email: string | null; plan: string | null } | { ok: false; error: string };

export function codexAccountInfo(result: unknown): CodexAccountInfo {
  const account = obj(obj(result)?.account);
  if (!account) return { ok: false, error: 'Not signed in to Codex' };
  if (account.type !== 'chatgpt') return { ok: false, error: 'No plan limits for this sign-in' };
  const email = typeof account.email === 'string' && account.email ? account.email : null;
  return { ok: true, email, plan: planLabel(account.planType) };
}

/** What `claude auth status --json` says about a Claude login. */
export function claudeAuthInfo(
  stdout: string,
): { ok: true; email: string | null; plan: string | null } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'Could not read the Claude Code sign-in' };
  }
  const status = obj(parsed);
  if (!status || status.loggedIn !== true)
    return { ok: false, error: 'Not signed in to Claude Code' };
  const email = typeof status.email === 'string' && status.email ? status.email : null;
  return { ok: true, email, plan: planLabel(status.subscriptionType) };
}

/**
 * Merge freshly reported windows into what an account had. A window the new
 * report leaves out is kept only once its reset time has passed (Claude drops a
 * window from its status line at `resets_at`, and the view shows it as reset);
 * one still inside its window but missing from the report is gone for real.
 */
export function mergeWindows(prev: UsageWindow[], next: UsageWindow[], now: number): UsageWindow[] {
  const seen = new Set(next.map((w) => w.id));
  const kept = prev.filter((w) => !seen.has(w.id) && w.resetsAt !== null && w.resetsAt <= now);
  const order = (w: UsageWindow): number => {
    const i = CLAUDE_WINDOWS.findIndex((c) => c.id === w.id);
    return i === -1 ? (w.id === 'primary' ? 0 : w.id === 'secondary' ? 1 : 99) : i;
  };
  return [...next, ...kept].sort((a, b) => order(a) - order(b));
}

/** Accounts in display order: Claude before Codex, `default` first, then by label. */
export function sortAccounts(accounts: UsageAccount[]): UsageAccount[] {
  return [...accounts].sort((a, b) => {
    if (a.provider !== b.provider) return a.provider === 'claude' ? -1 : 1;
    if (a.label === 'default' && b.label !== 'default') return -1;
    if (b.label === 'default' && a.label !== 'default') return 1;
    return a.label.localeCompare(b.label) || a.dir.localeCompare(b.dir);
  });
}

// --- the user's own status line --------------------------------------------

/**
 * Our injected `statusLine` wins over the user's (`--settings` is the
 * command-line tier), so the capture script runs THEIR command afterwards with
 * the same stdin and passes its output through. This picks the command Claude
 * Code would have run: local project settings, then shared project settings,
 * then the config dir's user settings - the first `statusLine` that names a
 * command. `sources` are parsed settings files in that order (null = missing
 * or unreadable).
 */
export type StatusLineConfig = {
  command: string;
  padding?: number;
  refreshInterval?: number;
  hideVimModeIndicator?: boolean;
};

export function effectiveStatusLine(sources: unknown[]): StatusLineConfig | null {
  for (const source of sources) {
    const line = obj(obj(source)?.statusLine);
    if (!line) continue;
    const command = typeof line.command === 'string' ? line.command.trim() : '';
    if ((line.type !== undefined && line.type !== 'command') || !command) continue;
    const out: StatusLineConfig = { command };
    const padding = num(line.padding);
    if (padding !== null) out.padding = padding;
    const refresh = num(line.refreshInterval);
    if (refresh !== null && refresh >= 1) out.refreshInterval = refresh;
    if (line.hideVimModeIndicator === true) out.hideVimModeIndicator = true;
    return out;
  }
  return null;
}

/**
 * The per-pty lookup table the capture script reads: one `<config dir>\t<file>`
 * line per account it may run under, `<file>` holding that account's status
 * line command. Dirs or files with a tab or newline are left out - the script
 * splits on both.
 */
export function statusLineMap(entries: Array<{ dir: string; commandFile: string }>): string {
  return entries
    .filter((e) => !/[\t\n]/.test(e.dir) && !/[\t\n]/.test(e.commandFile))
    .map((e) => `${e.dir}\t${e.commandFile}\n`)
    .join('');
}

// --- Windows: the status line runs under Git Bash ---------------------------

/**
 * `C:\Users\emmaw\.claude` as Git Bash spells it (`/c/Users/emmaw/.claude`),
 * or null for a path that is not drive-absolute. Claude Code on Windows runs
 * the status line command through Git Bash, where the script's `$HOME/.claude`
 * reads in this form - the lookup table needs a row under it too.
 */
export function msysPath(windowsPath: string): string | null {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath);
  if (!m) return null;
  const rest = m[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return `/${m[1].toLowerCase()}${rest ? `/${rest}` : ''}`;
}

/**
 * The reverse, for the `$PWD` a capture names (`/c/work/app` → `C:\work\app`);
 * anything else comes back unchanged.
 */
export function fromMsysPath(path: string): string {
  const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path);
  if (!m) return path;
  return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
}

// --- Codex app server (JSONL over stdio) ------------------------------------

/**
 * The requests we send `codex app-server`, in order: the handshake, then the
 * account and its rate limits. JSON-RPC 2.0 without the `jsonrpc` field, one
 * message per line (the protocol's documented framing).
 */
export function codexRequests(version: string): string[] {
  return [
    {
      method: 'initialize',
      id: 0,
      params: { clientInfo: { name: 'double0', title: 'double0', version } },
    },
    { method: 'initialized', params: {} },
    { method: 'account/read', id: 1, params: { refreshToken: false } },
    { method: 'account/rateLimits/read', id: 2 },
  ].map((m) => `${JSON.stringify(m)}\n`);
}

/**
 * Pull the responses out of the server's stdout so far: complete lines only
 * (the tail is returned as `rest` for the next chunk), notifications and
 * non-JSON noise skipped, keyed by request id.
 */
export function readCodexResponses(
  buffer: string,
  into: Map<number, { result?: unknown; error?: string }>,
): string {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  for (const line of lines) {
    let msg: Record<string, unknown> | null;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      continue;
    }
    if (!msg || typeof msg.id !== 'number' || msg.method !== undefined) continue;
    const error = obj(msg.error);
    into.set(
      msg.id,
      error
        ? { error: typeof error.message === 'string' ? error.message : 'Request failed' }
        : { result: msg.result },
    );
  }
  return rest;
}

/** A pty's status line capture file in the captures folder (agent-usage.ts writes it). */
export function usageCaptureFileName(ptyId: string): string {
  return `${encodeURIComponent(ptyId)}.usage`;
}
