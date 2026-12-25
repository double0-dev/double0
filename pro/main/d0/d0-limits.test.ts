import { describe, expect, it } from 'vitest';
import { createLimiter, D0_LIMITS, limitLine } from './d0-limits';

// The loops guard: a runaway agent hits a limit
// and is told when to try again; a well-behaved one never notices.

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('the d0 limiter', () => {
  it('lets 60 requests a minute through, then refuses with a retry time', () => {
    const c = clock();
    const l = createLimiter({ now: c.now });
    for (let i = 0; i < D0_LIMITS.request.capacity; i++)
      expect(l.take('pty-a', ['request'])).toEqual({ ok: true });
    const refused = l.take('pty-a', ['request']);
    expect(refused).toEqual({ ok: false, kind: 'request', retryInMs: 1000 });
    // One token back after a second.
    c.advance(1000);
    expect(l.take('pty-a', ['request'])).toEqual({ ok: true });
  });

  it('keeps each terminal its own buckets', () => {
    const l = createLimiter({ now: clock().now });
    for (let i = 0; i < 60; i++) l.take('pty-a', ['request']);
    expect(l.take('pty-a', ['request']).ok).toBe(false);
    expect(l.take('pty-b', ['request']).ok).toBe(true);
  });

  it('refuses a write past 20 a minute without spending a request token', () => {
    const c = clock();
    const l = createLimiter({ now: c.now });
    for (let i = 0; i < 20; i++) expect(l.take('pty', ['request', 'write']).ok).toBe(true);
    expect(l.take('pty', ['request', 'write'])).toMatchObject({ ok: false, kind: 'write' });
    // The refused write took nothing: 40 reads are still free.
    for (let i = 0; i < 40; i++) expect(l.take('pty', ['request']).ok).toBe(true);
    expect(l.take('pty', ['request']).ok).toBe(false);
  });

  it('allows one notification every 20 seconds', () => {
    const c = clock();
    const l = createLimiter({ now: c.now });
    expect(l.take('pty', ['notify']).ok).toBe(true);
    expect(l.take('pty', ['notify'])).toEqual({ ok: false, kind: 'notify', retryInMs: 20_000 });
    c.advance(19_999);
    expect(l.take('pty', ['notify']).ok).toBe(false);
    c.advance(1);
    expect(l.take('pty', ['notify']).ok).toBe(true);
  });

  it('never refills past the capacity, and forgets idle terminals', () => {
    const c = clock();
    const l = createLimiter({ now: c.now });
    l.take('pty', ['request']);
    c.advance(60 * 60_000);
    for (let i = 0; i < 60; i++) expect(l.take('pty', ['request']).ok).toBe(true);
    expect(l.take('pty', ['request']).ok).toBe(false);
    c.advance(11 * 60_000);
    l.take('other', ['request']);
    expect(l.size()).toBe(1);
  });

  it('names the limit and the wait in the refusal line', () => {
    expect(limitLine({ ok: false, kind: 'write', retryInMs: 2500 })).toBe(
      'slow down: more than 20 changes a minute from this terminal - try again in 3 s',
    );
    expect(limitLine({ ok: false, kind: 'notify', retryInMs: 10 })).toContain('in 1 s');
  });
});
