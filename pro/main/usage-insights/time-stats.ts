import type { InsightsEvent, TimeStats } from './schema';

/**
 * Time and limits from what main recorded: how long
 * sessions worked and waited on the user, how fast the user answered, how
 * many ran at once, and the plan windows "as seen". Counted only while the
 * app ran: an `app` start closes whatever a crash left open at the last
 * event before it, a quit closes everything. Pure.
 */
export type TimeOptions = {
  from: number;
  to: number;
  /** Whether a double0 session's time counts under the current filter. */
  included: (session: string) => boolean;
};

const overlap = (a: number, b: number, from: number, to: number): number =>
  Math.max(0, Math.min(b, to) - Math.max(a, from));

export function timeStats(events: InsightsEvent[], opts: TimeOptions): TimeStats {
  const { from, to } = opts;
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const open = new Map<string, { status: string; since: number }>();
  let workingMs = 0;
  let waitingMs = 0;
  const responses: number[] = [];
  let active = 0;
  let peak = 0;
  let peakAt: number | null = null;
  let since: number | null = null;
  let lastT = 0;

  const close = (session: string, at: number): void => {
    const s = open.get(session);
    if (!s) return;
    open.delete(session);
    if (s.status === 'active') {
      active -= 1;
      workingMs += overlap(s.since, at, from, to);
    } else if (s.status === 'needs-input') {
      waitingMs += overlap(s.since, at, from, to);
    }
  };
  const closeAll = (at: number): void => {
    for (const session of [...open.keys()]) close(session, at);
  };

  for (const ev of sorted) {
    if (ev.e === 'limit' || ev.e === 'agent' || ev.e === 'base') continue;
    if (since == null) since = ev.t;
    if (ev.e === 'app') {
      // A start after no quit was a crash: end the spans at the last event seen.
      closeAll(ev.state === 'quit' ? ev.t : lastT || ev.t);
      lastT = ev.t;
      continue;
    }
    lastT = ev.t;
    if (!opts.included(ev.session)) continue;
    if (ev.e === 'deleted') {
      close(ev.session, ev.t);
      continue;
    }
    const prev = open.get(ev.session);
    if (prev?.status === ev.status) continue;
    if (prev?.status === 'needs-input' && ev.status === 'active' && ev.t >= from && ev.t <= to)
      responses.push(ev.t - prev.since);
    close(ev.session, ev.t);
    if (ev.status === 'active' || ev.status === 'needs-input') {
      open.set(ev.session, { status: ev.status, since: ev.t });
      if (ev.status === 'active') {
        active += 1;
        if (active > peak && ev.t >= from && ev.t <= to) {
          peak = active;
          peakAt = ev.t;
        }
      }
    }
  }
  closeAll(to);

  const limits = new Map<string, TimeStats['limits'][number] & { above: boolean }>();
  for (const ev of sorted) {
    if (ev.e !== 'limit' || ev.t < from || ev.t > to) continue;
    const key = `${ev.account}\u001f${ev.window}`;
    const row = limits.get(key) ?? {
      account: ev.account,
      label: ev.label,
      window: ev.windowLabel,
      points: [],
      hits: 0,
      above: false,
    };
    row.points.push({ t: ev.t, percent: ev.percent });
    const above = ev.percent >= 100;
    if (above && !row.above) row.hits += 1;
    row.above = above;
    limits.set(key, row);
  }

  responses.sort((a, b) => a - b);
  return {
    since,
    workingMs,
    waitingMs,
    medianResponseMs: responses.length ? responses[Math.floor(responses.length / 2)] : null,
    responses: responses.length,
    peakParallel: peak,
    peakParallelAt: peakAt,
    limits: [...limits.values()].map((row) => ({
      account: row.account,
      label: row.label,
      window: row.window,
      points: row.points,
      hits: row.hits,
    })),
  };
}
