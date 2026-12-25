import { describe, expect, it } from 'vitest';
import { BucketStore } from './buckets';
import { cacheStats, makeKeyOf, modelSuggestions, runGlance, weekStartOf } from './query';
import { ZERO_USAGE, type InsightsEvent, type Rec, type RespRec } from './schema';

// Wednesday 2026-11-25, 18:00 local.
const NOW = new Date(2026, 10, 25, 18).getTime();
const at = (day: number, hour = 12) => new Date(2026, 10, day, hour).getTime();
let seq = 0;
const resp = (over: Partial<RespRec> = {}): RespRec => ({
  k: 'resp',
  agent: 'claude',
  t: at(25),
  cwd: '/work/acme',
  session: 'conv-1',
  subagent: false,
  id: `r${seq++}`,
  model: 'claude-sonnet-5-5',
  usage: { ...ZERO_USAGE, input: 1_000_000 },
  ...over,
});
const bucketsOf = (recs: Rec[]) => {
  const s = new BucketStore();
  for (const r of recs) s.add(r, 'f');
  return [...s.buckets.values()];
};
const QUERY = {
  roots: [{ key: 'p:acme', path: '/work/acme' }],
  include: null,
  period: '7d' as const,
  sessionKeys: { 'sess-login': 's:sess-login' },
};

describe('makeKeyOf', () => {
  it('attributes a linked conversation to its double0 session before any folder', () => {
    const events: InsightsEvent[] = [
      { t: 1, e: 'agent', agent: 'claude', agentSession: 'conv-1', session: 'sess-login' },
    ];
    const keyOf = makeKeyOf(QUERY, events);
    expect(keyOf({ cwd: '/work/acme', session: 'conv-1' })).toBe('s:sess-login');
    expect(keyOf({ cwd: '/work/acme', session: 'conv-2' })).toBe('p:acme');
    // The conversation tab runs under the double0 session's own id.
    expect(keyOf({ cwd: '/elsewhere', session: 'sess-login' })).toBe('s:sess-login');
    expect(keyOf({ cwd: '', session: 'unknown' })).toBeNull();
  });
});

describe('runGlance', () => {
  it("sums each session, today, this week per key and last week's headline", () => {
    const events: InsightsEvent[] = [
      { t: 1, e: 'agent', agent: 'claude', agentSession: 'conv-1', session: 'sess-login' },
    ];
    const g = runGlance({
      buckets: bucketsOf([
        resp(),
        resp({ t: at(23) }), // Monday this week
        resp({ t: at(20), session: 'conv-9' }), // last week, project only
      ]),
      query: QUERY,
      events,
      now: NOW,
    });
    expect(g.weekStart).toBe('2026-11-23');
    expect(g.sessions['sess-login']).toEqual({ cost: 4, tokens: 2_000_000, today: 2 });
    expect(g.today.cost).toBeCloseTo(2);
    expect(g.week).toEqual({ 's:sess-login': 4 });
    expect(g.lastWeek).toMatchObject({
      start: '2026-11-16',
      cost: 2,
      topKey: 'p:acme',
      topSessionKey: null,
    });
  });

  it('starts the week on Monday, a Sunday included in the week before', () => {
    expect(weekStartOf(new Date(2026, 10, 29, 23).getTime())).toBe('2026-11-23');
    expect(weekStartOf(new Date(2026, 10, 30, 1).getTime())).toBe('2026-11-30');
  });
});

describe('cacheStats', () => {
  it('works out the share read from cache and flags sessions that write more than they read', () => {
    const recs = [
      resp({ usage: { ...ZERO_USAGE, input: 100_000, cacheRead: 900_000 } }),
      resp({
        session: 'churn',
        usage: { ...ZERO_USAGE, cacheWrite1h: 1_000_000, cacheRead: 500_000 },
      }),
    ];
    const buckets = bucketsOf(recs);
    const c = cacheStats(buckets, makeKeyOf(QUERY, []), ['2026-11-25']);
    expect(c.hitRate).toBeCloseTo(1_400_000 / 2_500_000);
    expect(c.wasteful).toEqual([
      // Sonnet 5.5: 1h writes $4/M against $2/M input.
      expect.objectContaining({
        session: 'churn',
        writes: 1_000_000,
        reads: 500_000,
        writeCost: 2,
      }),
    ]);
    expect(c.daily).toEqual([{ day: '2026-11-25', hitRate: expect.any(Number) }]);
  });
});

describe('modelSuggestions', () => {
  it('prices Opus subagents on Sonnet 5.5 and Fable main agents on Opus 5.5', () => {
    const out = modelSuggestions(
      bucketsOf([
        resp({
          subagent: true,
          model: 'claude-opus-5-5',
          usage: { ...ZERO_USAGE, input: 1_000_000, output: 100_000 },
        }),
        resp({ model: 'claude-fable-5-2', usage: { ...ZERO_USAGE, output: 1_000_000 } }),
        // Already the cheap one: nothing to say.
        resp({ subagent: true, model: 'claude-sonnet-5-5' }),
      ]),
    );
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'main',
        model: 'claude-fable-5-2',
        alt: 'claude-opus-5-5',
        cost: 40,
        altCost: 20,
      }),
      expect.objectContaining({
        kind: 'subagents',
        model: 'claude-opus-5-5',
        alt: 'claude-sonnet-5-5',
        cost: 6,
        altCost: 3,
      }),
    ]);
  });
});
