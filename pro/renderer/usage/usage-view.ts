import type { UsageAccount, UsageProvider, UsageSnapshot, UsageWindow } from './usage-store';

/**
 * What the status bar's usage item shows, decided purely from main's snapshot,
 * the focused tab's pty and the clock
 *:
 *
 * - `agent` - the focused tab's agent has reported which account it runs under:
 *   the bar shows that account (`work 42%`), the popover opens on it in full
 *   with every other account below, compact.
 * - `idle` - a plain terminal, an editor tab, or an agent that has not reported
 *   in yet: just a gauge icon; the popover lists every account.
 * - `hidden` - no account has ever reported (no agent used, or a platform the
 *   capture does not run on): nothing to show, so no item at all.
 *
 * Tone thresholds match the design: amber from 70 %, red from 90 %. The icon
 * takes the worst tone of what the popover would show first - the active
 * account, or every account while idle - so a nearly spent weekly window is
 * visible without opening anything.
 */

export type UsageTone = 'ok' | 'warning' | 'danger';

export function toneFor(percent: number): UsageTone {
  if (percent >= 90) return 'danger';
  if (percent >= 70) return 'warning';
  return 'ok';
}

const worse = (a: UsageTone | null, b: UsageTone): UsageTone => {
  const rank = { ok: 0, warning: 1, danger: 2 } as const;
  return a === null || rank[b] > rank[a] ? b : a;
};

export type WindowView = {
  id: string;
  label: string;
  /** Compact-row label: `5h`, `week`, `day`. */
  short: string;
  /** Rounded 0-100 for the bar; 0 once the window has reset. */
  percent: number;
  tone: UsageTone;
  /** `resets in 2h 14m`, `resets Thu 09:00`, `reset` - or null when unknown. */
  resetText: string | null;
};

export type AccountView = {
  key: string;
  provider: UsageProvider;
  providerName: string;
  label: string;
  /** The remote host the account lives on, null = this computer. */
  hostId: string | null;
  /** That host's label, null = this computer. */
  machine: string | null;
  /** The account's tag: `default`, or `default · build-box` for a host's. */
  tag: string;
  /** Its host is unreachable: the last numbers, shown greyed. */
  stale: boolean;
  email: string | null;
  plan: string | null;
  windows: WindowView[];
  /** Worst tone across the windows, null without any. */
  tone: UsageTone | null;
  updatedAt: number | null;
  error: string | null;
};

export type UsageView =
  | { kind: 'hidden' }
  | { kind: 'agent'; active: AccountView; others: AccountView[]; alert: UsageTone | null }
  | { kind: 'idle'; accounts: AccountView[]; alert: UsageTone | null };

export const PROVIDER_NAMES: Record<UsageProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

const pad = (n: number): string => String(n).padStart(2, '0');

/** `resets in 2h 14m` within a day, `resets Thu 09:00` beyond, `reset` once passed. */
export function formatReset(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null) return null;
  const ms = resetsAt - now;
  if (ms <= 0) return 'reset';
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m === 0 ? `resets in ${h}h` : `resets in ${h}h ${m}m`;
  }
  const d = new Date(resetsAt);
  const day = d.toLocaleDateString(undefined, { weekday: 'short' });
  return `resets ${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `updated just now` / `updated 5m ago` / `updated 2h ago` / `updated 3d ago`. */
export function formatUpdated(updatedAt: number | null, now: number): string | null {
  if (updatedAt === null) return null;
  const mins = Math.floor(Math.max(0, now - updatedAt) / 60_000);
  if (mins < 1) return 'updated just now';
  if (mins < 60) return `updated ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `updated ${hours}h ago`;
  return `updated ${Math.floor(hours / 24)}d ago`;
}

/** `5h` for the 5-hour windows, `week` / `day` for the long ones, else the label itself. */
export function shortWindowLabel(w: Pick<UsageWindow, 'id' | 'label'>): string {
  if (w.id === 'five_hour') return '5h';
  if (w.id === 'seven_day' || w.label === 'Weekly') return 'week';
  if (w.label === 'Daily') return 'day';
  if (w.id === 'spend_limit') return 'spend';
  return w.label.replace(/ window$/, '');
}

export function windowView(w: UsageWindow, now: number): WindowView {
  const reset = w.resetsAt !== null && w.resetsAt <= now;
  const percent = reset ? 0 : Math.max(0, Math.min(100, Math.round(w.usedPercent)));
  return {
    id: w.id,
    label: w.label,
    short: shortWindowLabel(w),
    percent,
    tone: toneFor(percent),
    resetText: formatReset(w.resetsAt, now),
  };
}

/** What the view knows about each remote host (label, connected) - by id. */
export type UsageHosts = Record<string, { label: string; reachable: boolean }>;

export function accountView(a: UsageAccount, now: number, hosts: UsageHosts = {}): AccountView {
  const windows = a.windows.map((w) => windowView(w, now));
  let tone: UsageTone | null = null;
  for (const w of windows) tone = worse(tone, w.tone);
  const hostId = a.hostId ?? null;
  const machine = hostId ? (hosts[hostId]?.label ?? 'a server') : null;
  return {
    key: a.key,
    provider: a.provider,
    providerName: PROVIDER_NAMES[a.provider],
    label: a.label,
    hostId,
    machine,
    tag: machine ? `${a.label} · ${machine}` : a.label,
    stale: hostId ? hosts[hostId]?.reachable !== true : false,
    email: a.email,
    plan: a.plan,
    windows,
    tone,
    updatedAt: a.updatedAt,
    error: a.error,
  };
}

export function buildUsageView(
  snapshot: UsageSnapshot,
  focusedPtyId: string | null,
  now: number,
  hosts: UsageHosts = {},
): UsageView {
  const accounts = snapshot.accounts.map((a) => accountView(a, now, hosts));
  const activeKey = focusedPtyId ? snapshot.ptys[focusedPtyId] : undefined;
  const active = activeKey ? accounts.find((a) => a.key === activeKey) : undefined;
  if (active) {
    return {
      kind: 'agent',
      active,
      others: accounts.filter((a) => a !== active),
      alert: active.tone,
    };
  }
  if (accounts.length === 0) return { kind: 'hidden' };
  let alert: UsageTone | null = null;
  // An unreachable host's last numbers are not news worth a coloured icon.
  for (const a of accounts) if (a.tone && !a.stale) alert = worse(alert, a.tone);
  return { kind: 'idle', accounts, alert };
}

/** The newest `updatedAt` among the accounts shown - the popover header's "updated …". */
export function lastUpdated(accounts: AccountView[]): number | null {
  let latest: number | null = null;
  for (const a of accounts) {
    if (a.updatedAt !== null && (latest === null || a.updatedAt > latest)) latest = a.updatedAt;
  }
  return latest;
}

export type MachineGroup = {
  hostId: string | null;
  /** `This computer` or the host's label. */
  title: string;
  accounts: AccountView[];
};

/**
 * The popover's "Other accounts", one group per machine (one
 * row per config dir per machine, never merged): this computer first, then
 * each host by label. A list with no host account is one untitled group -
 * the popover then reads exactly as it did before hosts existed - unless
 * `titled` (the tab's own account is a host's: "This computer" says whose
 * the rest are).
 */
export function groupByMachine(accounts: AccountView[], titled = false): MachineGroup[] {
  if (!titled && !accounts.some((a) => a.hostId)) {
    return accounts.length ? [{ hostId: null, title: '', accounts }] : [];
  }
  const groups = new Map<string | null, MachineGroup>();
  for (const a of accounts) {
    let g = groups.get(a.hostId);
    if (!g) {
      g = { hostId: a.hostId, title: a.machine ?? 'This computer', accounts: [] };
      groups.set(a.hostId, g);
    }
    g.accounts.push(a);
  }
  return [...groups.values()].sort((x, y) => {
    if (x.hostId === null) return -1;
    if (y.hostId === null) return 1;
    return x.title.localeCompare(y.title);
  });
}

/** `build-box is unreachable - last seen 14:02` (`- never seen` without numbers). */
export function staleText(a: Pick<AccountView, 'machine' | 'updatedAt'>): string {
  const who = a.machine ?? 'The server';
  if (a.updatedAt === null) return `${who} is unreachable`;
  const d = new Date(a.updatedAt);
  return `${who} is unreachable - last seen ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The popover's line for a tab on a host whose daemon predates the `usage`
 * capability: its limits stay on the host until the app's
 * runtime there is updated (the next connect pushes it).
 */
export function usageNeedsUpdateText(hostLabel: string): string {
  return `Update the runtime on ${hostLabel} to see its limits`;
}
