import { describe, expect, it } from 'vitest';
import { BucketStore } from './buckets';
import { periodDays, runQuery, toolGroup } from './query';
import { ZERO_USAGE, type InsightsQuery, type Rec, type RespRec } from './schema';

const NOW = new Date(2026, 10, 20, 18, 0).getTime();
const daysAgo = (n: number, hour = 12) => new Date(2026, 10, 20 - n, hour).getTime();
let seq = 0;
const resp = (over: Partial<RespRec> = {}): RespRec => ({
  k: 'resp',
  agent: 'claude',
  t: daysAgo(0),
  cwd: '/work/acme',
  session: 'sess-1',
  subagent: false,
  id: `r${seq++}`,
  model: 'claude-sonnet-5-5',
  usage: { ...ZERO_USAGE, input: 1_000_000, output: 100_000 },
  ...over,
});

function store(recs: Rec[]): BucketStore {
  const s = new BucketStore();
  for (const r of recs) s.add(r, 'f');
  return s;
}

const query = (over: Partial<InsightsQuery> = {}): InsightsQuery => ({
  roots: [
    { key: 'p:acme', path: '/work/acme' },
    { key: 's:login', path: '/work/acme/.worktree/login' },
  ],
  include: null,
  period: '7d',
  sessionKeys: {},
  ...over,
});

const run = (recs: Rec[], q = query()) =>
  runQuery({ buckets: store(recs).buckets.values(), query: q, events: [], now: NOW });

describe('runQuery', () => {
  it('attributes usage to the deepest folder: a session worktree before its project', () => {
    const r = run([resp(), resp({ cwd: '/work/acme/.worktree/login/src', session: 'sess-2' })]);
    expect(r.byKey.map((k) => k.key).sort()).toEqual(['p:acme', 's:login']);
    // $2 in + $1 out per response on Sonnet 5.5.
    expect(r.totals.cost).toBeCloseTo(6);
  });

  it('lists folders in no project as Other, and leaves them out of a filter', () => {
    const recs = [resp(), resp({ cwd: '/work/side-project' })];
    expect(run(recs).other.map((o) => o.cwd)).toEqual(['/work/side-project']);
    expect(run(recs).totals.cost).toBeCloseTo(6);
    const filtered = run(recs, query({ include: ['p:acme'] }));
    expect(filtered.other).toEqual([]);
    expect(filtered.totals.cost).toBeCloseTo(3);
  });

  it('counts only the period, and compares with the period before it', () => {
    const r = run([resp(), resp({ t: daysAgo(3) }), resp({ t: daysAgo(10) })]);
    expect(r.days).toHaveLength(7);
    expect(r.totals.responses).toBe(2);
    expect(r.previous.responses).toBe(1);
    expect(
      run([resp(), resp({ t: daysAgo(3) })], query({ period: 'today' })).totals.responses,
    ).toBe(1);
  });

  it('keeps a model with no price out of the cost, counted as unpriced tokens', () => {
    const r = run([resp({ model: 'glm-4.7-free', usage: { ...ZERO_USAGE, output: 500 } })]);
    expect(r.totals.cost).toBe(0);
    expect(r.totals.unpricedTokens).toBe(500);
  });

  it("uses an agent's own bill when the model has no list price", () => {
    const r = run([
      resp({ model: 'kimi-k2.5', id: null, cost: 0.75, usage: { ...ZERO_USAGE, output: 10 } }),
    ]);
    expect(r.totals.cost).toBeCloseTo(0.75);
    expect(r.totals.unpricedTokens).toBe(0);
  });

  it('ranks top sessions by cost and splits subagent use out', () => {
    const r = run([
      resp(),
      resp({ session: 'sess-2', subagent: true, usage: { ...ZERO_USAGE, output: 1_000_000 } }),
    ]);
    expect(r.topSessions[0]).toMatchObject({ session: 'sess-2', model: 'claude-sonnet-5-5' });
    expect(r.subagent.cost).toBeCloseTo(10);
  });

  it('sums activity, groups MCP tools per server and skips a detached HEAD branch', () => {
    const base = {
      agent: 'claude' as const,
      t: daysAgo(0),
      cwd: '/work/acme',
      session: 'sess-1',
      subagent: false,
    };
    const r = run([
      resp({
        tools: { Edit: 2, mcp__notion__fetch: 1, mcp__notion__search: 1 },
        files: ['/work/acme/a.ts'],
        branch: 'HEAD',
      }),
      { ...base, k: 'prompt' },
      { ...base, k: 'turn', ms: 20_000 },
    ]);
    expect(r.activity.tools).toEqual({ Edit: 2, mcp__notion: 2 });
    expect(r.activity.files).toEqual([{ path: '/work/acme/a.ts', key: 'p:acme', count: 1 }]);
    expect(r.activity.branches).toEqual([]);
    expect(r.prompts).toBe(1);
    expect(r.activity.turnHist[2]).toBe(1);
  });

  it('works out streaks from active days, a streak ending yesterday still counting', () => {
    const r = run([resp({ t: daysAgo(1) }), resp({ t: daysAgo(2) }), resp({ t: daysAgo(5) })]);
    expect(r.fun.currentStreak).toBe(2);
    expect(r.fun.longestStreak).toBe(2);
    expect(r.fun.activeDays).toBe(3);
    expect(r.fun.calendar).toHaveLength(365);
    expect(r.fun.heatmap.flat().reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('stays small enough to send to a window', () => {
    const recs = Array.from({ length: 400 }, (_, i) =>
      resp({ session: `s${i}`, t: daysAgo(i % 30), cwd: `/work/f${i % 50}`, model: `m${i % 12}` }),
    );
    expect(JSON.stringify(run(recs, query({ period: 'all' }))).length).toBeLessThan(200_000);
  });
});

describe('periodDays', () => {
  it('steps by calendar day', () => {
    expect(periodDays('7d', NOW, null)).toEqual([
      '2026-11-14',
      '2026-11-15',
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
    ]);
    expect(periodDays('all', NOW, '2026-11-18')).toHaveLength(3);
  });
});

describe('toolGroup', () => {
  it('keeps a server name with underscores whole', () => {
    expect(toolGroup('mcp__plugin_chrome-devtools__click')).toBe('mcp__plugin_chrome-devtools');
    expect(toolGroup('Bash')).toBe('Bash');
  });
});
