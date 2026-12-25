import { describe, expect, it } from 'vitest';
import type { DeviceLogEntryWire } from '../../preload/devices';
import { appendEntries, filterEntries, PANEL_CAP, timeOf } from './device-logs-view';

const e = (seq: number, over: Partial<DeviceLogEntryWire> = {}): DeviceLogEntryWire => ({
  seq,
  ts: seq * 1000,
  level: 'info',
  source: 'system',
  text: `line ${seq}`,
  ...over,
});

describe('filterEntries', () => {
  it('pins crashes apart from the rows', () => {
    // A crash scrolled away under app chatter is the one line that must not be missed.
    const r = filterEntries(
      [e(1), e(2, { source: 'crash', level: 'fault', text: 'crashed' }), e(3)],
      { level: 'all', query: '' },
    );
    expect(r.crashes.map((x) => x.seq)).toEqual([2]);
    expect(r.rows.map((x) => x.seq)).toEqual([1, 3]);
  });

  it('shows rows at or above the chosen level', () => {
    const entries = [
      e(1, { level: 'debug' }),
      e(2, { level: 'warn' }),
      e(3, { level: 'error' }),
      e(4, { level: 'fault' }),
    ];
    expect(filterEntries(entries, { level: 'warn', query: '' }).rows.map((x) => x.seq)).toEqual([
      2, 3, 4,
    ]);
    expect(filterEntries(entries, { level: 'error', query: '' }).rows.map((x) => x.seq)).toEqual([
      3, 4,
    ]);
  });

  it('matches the query in the text or the tag, ignoring case and spaces around it', () => {
    const entries = [
      e(1, { text: 'Request FAILED' }),
      e(2, { tag: 'com.acme.network', text: 'ok' }),
      e(3, { text: 'other' }),
    ];
    expect(
      filterEntries(entries, { level: 'all', query: '  failed ' }).rows.map((x) => x.seq),
    ).toEqual([1]);
    expect(
      filterEntries(entries, { level: 'all', query: 'NETWORK' }).rows.map((x) => x.seq),
    ).toEqual([2]);
  });

  it('filters crashes by the same query', () => {
    const entries = [
      e(1, { source: 'crash', level: 'fault', tag: 'com.acme.notes', text: 'crashed' }),
      e(2, { source: 'crash', level: 'fault', tag: 'com.acme.other', text: 'crashed' }),
    ];
    expect(
      filterEntries(entries, { level: 'all', query: 'notes' }).crashes.map((x) => x.seq),
    ).toEqual([1]);
  });

  it('keeps the newest rows up to the panel cap', () => {
    const entries = Array.from({ length: PANEL_CAP + 5 }, (_, i) => e(i + 1));
    const rows = filterEntries(entries, { level: 'all', query: '' }).rows;
    expect(rows).toHaveLength(PANEL_CAP);
    expect(rows[0].seq).toBe(6);
    expect(rows.at(-1)?.seq).toBe(PANEL_CAP + 5);
  });
});

describe('appendEntries', () => {
  it('appends only entries newer than the last one held', () => {
    // A reload re-reads the ring, overlapping what the panel already shows.
    const next = appendEntries([e(1), e(2)], [e(2), e(3), e(4)]);
    expect(next.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
  });

  it('returns the same list when nothing is new', () => {
    const current = [e(1), e(2)];
    expect(appendEntries(current, [e(1), e(2)])).toBe(current);
    expect(appendEntries(current, [])).toBe(current);
  });

  it('keeps the newest entries past the cap', () => {
    const next = appendEntries([e(1), e(2), e(3)], [e(4), e(5)], 4);
    expect(next.map((x) => x.seq)).toEqual([2, 3, 4, 5]);
  });

  it('takes everything into an empty list', () => {
    expect(appendEntries([], [e(7), e(8)]).map((x) => x.seq)).toEqual([7, 8]);
  });
});

describe('timeOf', () => {
  it('writes local time with milliseconds', () => {
    expect(timeOf(new Date(2026, 10, 30, 7, 3, 9, 45).getTime())).toBe('07:03:09.045');
  });
});
