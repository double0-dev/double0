import { describe, expect, it } from 'vitest';
import { timeStats } from './time-stats';
import type { InsightsEvent } from './schema';

const MIN = 60_000;
const all = { from: 0, to: 1_000 * MIN, included: () => true };
const status = (t: number, session: string, s: string): InsightsEvent => ({
  t: t * MIN,
  e: 'status',
  session,
  status: s,
});

describe('timeStats', () => {
  it('sums working and waiting time and the time the user took to answer', () => {
    const r = timeStats(
      [
        { t: 0, e: 'app', state: 'start' },
        status(0, 'a', 'active'),
        status(10, 'a', 'needs-input'),
        status(13, 'a', 'active'),
        status(20, 'a', 'idle'),
        { t: 30 * MIN, e: 'app', state: 'quit' },
      ],
      all,
    );
    expect(r.workingMs).toBe(17 * MIN);
    expect(r.waitingMs).toBe(3 * MIN);
    expect(r.medianResponseMs).toBe(3 * MIN);
    expect(r.since).toBe(0);
  });

  // A crash leaves no quit: the next start must end the spans at the last
  // thing seen, not count the hours the app was not running.
  it('ends spans left open by a crash at the last event before the next start', () => {
    const r = timeStats(
      [
        status(0, 'a', 'active'),
        status(5, 'b', 'idle'),
        { t: 500 * MIN, e: 'app', state: 'start' },
      ],
      all,
    );
    expect(r.workingMs).toBe(5 * MIN);
  });

  it('finds the most sessions working at once', () => {
    const r = timeStats(
      [
        status(0, 'a', 'active'),
        status(1, 'b', 'active'),
        status(2, 'c', 'active'),
        status(3, 'b', 'idle'),
      ],
      all,
    );
    expect(r.peakParallel).toBe(3);
    expect(r.peakParallelAt).toBe(2 * MIN);
  });

  it('counts only sessions under the filter, and only the period', () => {
    const events = [
      status(0, 'a', 'active'),
      status(0, 'b', 'active'),
      status(10, 'a', 'idle'),
      status(10, 'b', 'idle'),
    ];
    expect(timeStats(events, { ...all, included: (s) => s === 'a' }).workingMs).toBe(10 * MIN);
    expect(
      timeStats(events, { from: 5 * MIN, to: 1_000 * MIN, included: () => true }).workingMs,
    ).toBe(10 * MIN);
  });

  it('counts a deleted session out', () => {
    const r = timeStats(
      [status(0, 'a', 'active'), { t: 4 * MIN, e: 'deleted', session: 'a' }],
      all,
    );
    expect(r.workingMs).toBe(4 * MIN);
  });

  it('keeps plan window points and counts each time a limit was reached', () => {
    const limit = (t: number, percent: number): InsightsEvent => ({
      t,
      e: 'limit',
      account: 'claude:~/.claude',
      label: 'emmaw@example.com',
      window: 'five_hour',
      windowLabel: '5-hour',
      percent,
      resetsAt: null,
    });
    const r = timeStats(
      [limit(1, 40), limit(2, 100), limit(3, 100), limit(4, 10), limit(5, 101)],
      all,
    );
    expect(r.limits).toEqual([
      expect.objectContaining({
        window: '5-hour',
        hits: 2,
        points: expect.arrayContaining([{ t: 2, percent: 100 }]),
      }),
    ]);
  });
});
