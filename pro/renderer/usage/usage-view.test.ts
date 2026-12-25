import { describe, expect, it } from 'vitest';
import {
  buildUsageView,
  formatReset,
  formatUpdated,
  lastUpdated,
  shortWindowLabel,
  toneFor,
  windowView,
  type AccountView,
  groupByMachine,
  staleText,
  usageNeedsUpdateText,
} from './usage-view';
import type { UsageAccount, UsageSnapshot } from './usage-store';

const NOW = new Date(2026, 8, 21, 12, 0, 0).getTime();
const MIN = 60_000;

const account = (over: Partial<UsageAccount> & Pick<UsageAccount, 'key'>): UsageAccount => ({
  provider: 'claude',
  dir: '/Users/emmaw/.claude',
  explicitDir: false,
  label: 'default',
  email: 'emmaw@example.com',
  plan: 'Max',
  windows: [],
  updatedAt: NOW - 5 * MIN,
  error: null,
  ...over,
});

const WORK = account({
  key: 'claude:/Users/emmaw/.claude-work',
  label: 'work',
  windows: [
    { id: 'five_hour', label: 'Current session', usedPercent: 42.4, resetsAt: NOW + 134 * MIN },
    {
      id: 'seven_day',
      label: 'Week · all models',
      usedPercent: 61,
      resetsAt: NOW + 3 * 24 * 60 * MIN,
    },
  ],
});
const PERSONAL = account({
  key: 'claude:/Users/emmaw/.claude-personal',
  label: 'personal',
  windows: [
    { id: 'five_hour', label: 'Current session', usedPercent: 12, resetsAt: NOW + 60 * MIN },
  ],
});
const CODEX = account({
  key: 'codex:/Users/emmaw/.codex',
  provider: 'codex',
  windows: [
    { id: 'secondary', label: 'Weekly', usedPercent: 74, resetsAt: NOW + 2 * 24 * 60 * MIN },
  ],
});

const snapshot = (ptys: Record<string, string> = {}): UsageSnapshot => ({
  accounts: [WORK, PERSONAL, CODEX],
  ptys,
});

describe('buildUsageView', () => {
  it("shows the focused tab's account in full and every other account below", () => {
    const view = buildUsageView(
      snapshot({ 'conversation:abc': WORK.key }),
      'conversation:abc',
      NOW,
    );
    expect(view.kind).toBe('agent');
    if (view.kind !== 'agent') return;
    expect(view.active).toMatchObject({ label: 'work', providerName: 'Claude Code', plan: 'Max' });
    expect(view.active.windows.map((w) => w.percent)).toEqual([42, 61]);
    expect(view.others.map((a) => a.label)).toEqual(['personal', 'default']);
  });

  it("alerts on the active account's worst window only", () => {
    // Codex at 74 % is elsewhere - the item speaks for the tab it sits under.
    const view = buildUsageView(snapshot({ tab: WORK.key }), 'tab', NOW);
    expect(view.kind === 'agent' && view.alert).toBe('ok');
  });

  it('goes idle on a tab whose agent has not reported, alerting on any account', () => {
    // A plain terminal, an editor tab, or a Claude still starting up.
    const view = buildUsageView(snapshot({ other: WORK.key }), 'plain-tab', NOW);
    expect(view).toMatchObject({ kind: 'idle', alert: 'warning' });
    if (view.kind === 'idle') expect(view.accounts).toHaveLength(3);
    expect(buildUsageView(snapshot(), null, NOW).kind).toBe('idle');
  });

  it('hides the item until any account has reported', () => {
    expect(buildUsageView({ accounts: [], ptys: {} }, 'tab', NOW)).toEqual({ kind: 'hidden' });
  });

  it('treats a pty mapped to an account main no longer lists as idle', () => {
    const view = buildUsageView(snapshot({ tab: 'claude:/gone' }), 'tab', NOW);
    expect(view.kind).toBe('idle');
  });
});

describe('windows', () => {
  it('rounds and clamps the percentage and tones it from 70 and 90', () => {
    expect(toneFor(69.9)).toBe('ok');
    expect(toneFor(70)).toBe('warning');
    expect(toneFor(89)).toBe('warning');
    expect(toneFor(90)).toBe('danger');
    const over = windowView(
      { id: 'spend_limit', label: 'Spend limit', usedPercent: 112, resetsAt: null },
      NOW,
    );
    expect(over).toMatchObject({ percent: 100, tone: 'danger', resetText: null });
  });

  it('shows a window whose reset has passed as empty and reset - the old number is stale', () => {
    const w = windowView(
      { id: 'five_hour', label: 'Current session', usedPercent: 97, resetsAt: NOW - MIN },
      NOW,
    );
    expect(w).toMatchObject({ percent: 0, tone: 'ok', resetText: 'reset' });
  });

  it('shortens a window for the compact rows, whichever CLI it came from', () => {
    expect(shortWindowLabel({ id: 'five_hour', label: 'Current session' })).toBe('5h');
    expect(shortWindowLabel({ id: 'seven_day', label: 'Week · all models' })).toBe('week');
    expect(shortWindowLabel({ id: 'primary', label: '5h window' })).toBe('5h');
    expect(shortWindowLabel({ id: 'secondary', label: 'Weekly' })).toBe('week');
    expect(shortWindowLabel({ id: 'primary', label: 'Daily' })).toBe('day');
  });

  it('counts down within a day and names the day beyond', () => {
    expect(formatReset(NOW + 134 * MIN, NOW)).toBe('resets in 2h 14m');
    expect(formatReset(NOW + 120 * MIN, NOW)).toBe('resets in 2h');
    expect(formatReset(NOW + 30 * 1000, NOW)).toBe('resets in 1m');
    const thu = new Date(2026, 8, 24, 9, 5).getTime();
    const day = new Date(thu).toLocaleDateString(undefined, { weekday: 'short' });
    expect(formatReset(thu, NOW)).toBe(`resets ${day} 09:05`);
    expect(formatReset(null, NOW)).toBeNull();
  });
});

describe('formatUpdated', () => {
  it('reads as a short age', () => {
    expect(formatUpdated(NOW - 20 * 1000, NOW)).toBe('updated just now');
    expect(formatUpdated(NOW - 5 * MIN, NOW)).toBe('updated 5m ago');
    expect(formatUpdated(NOW - 3 * 60 * MIN, NOW)).toBe('updated 3h ago');
    expect(formatUpdated(NOW - 50 * 60 * MIN, NOW)).toBe('updated 2d ago');
    expect(formatUpdated(null, NOW)).toBeNull();
  });

  it('takes the newest account for the header', () => {
    const views = [{ updatedAt: 5 }, { updatedAt: null }, { updatedAt: 9 }] as AccountView[];
    expect(lastUpdated(views)).toBe(9);
    expect(lastUpdated([])).toBeNull();
  });
});

describe('accounts on several machines', () => {
  const acct = (key: string, label: string, hostId?: string) => ({
    key,
    label,
    provider: 'claude' as const,
    dir: '/x',
    explicitDir: false,
    email: null,
    plan: null,
    windows: [{ id: 'five_hour', label: 'Current session', usedPercent: 95, resetsAt: null }],
    updatedAt: new Date(2026, 9, 31, 9, 5).getTime(),
    error: null,
    ...(hostId ? { hostId } : {}),
  });
  const hosts = {
    h1: { label: 'build-box', reachable: false },
    h2: { label: 'gpu-box', reachable: true },
  };

  it('tags a host account with its machine and greys an unreachable one', () => {
    const view = buildUsageView(
      { accounts: [acct('a', 'default'), acct('b', 'default', 'h1')], ptys: { t: 'b' } },
      't',
      0,
      hosts,
    );
    expect(view.kind === 'agent' && view.active).toMatchObject({
      tag: 'default · build-box',
      machine: 'build-box',
      stale: true,
    });
  });

  it('groups this computer first, then hosts by label - one untitled group with no host', () => {
    const view = (accounts: ReturnType<typeof acct>[]) =>
      buildUsageView({ accounts, ptys: {} }, null, 0, hosts);
    const mixed = view([acct('z', 'work', 'h2'), acct('a', 'default'), acct('b', 'x', 'h1')]);
    expect(
      mixed.kind === 'idle' &&
        groupByMachine(mixed.accounts).map((g) => [g.title, g.accounts.length]),
    ).toEqual([
      ['This computer', 1],
      ['build-box', 1],
      ['gpu-box', 1],
    ]);
    const local = view([acct('a', 'default'), acct('b', 'work')]);
    expect(local.kind === 'idle' && groupByMachine(local.accounts).map((g) => g.title)).toEqual([
      '',
    ]);
  });

  it('keeps an unreachable host out of the alert colour', () => {
    const view = buildUsageView(
      { accounts: [acct('b', 'default', 'h1')], ptys: {} },
      null,
      0,
      hosts,
    );
    expect(view).toMatchObject({ kind: 'idle', alert: null });
  });

  it('says when an unreachable host was last seen', () => {
    expect(
      staleText({ machine: 'build-box', updatedAt: new Date(2026, 9, 31, 14, 2).getTime() }),
    ).toBe('build-box is unreachable - last seen 14:02');
    expect(staleText({ machine: 'build-box', updatedAt: null })).toBe('build-box is unreachable');
  });
});

describe('usageNeedsUpdateText', () => {
  it('names the host in the line of a daemon that predates usage', () => {
    expect(usageNeedsUpdateText('build-box')).toBe(
      'Update the runtime on build-box to see its limits',
    );
  });
});
