import { describe, expect, it, vi } from 'vitest';
import type { LogEntry } from './device-backend';
import { ENTRY_TEXT_CAP, formatEntry, LogRing, parseLevel } from './device-logs';

const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  ts: 1_000,
  level: 'info',
  source: 'app-output',
  text: 'hello',
  ...over,
});

describe('LogRing', () => {
  it('numbers entries from 1 and reports the last number', () => {
    const r = new LogRing();
    expect(r.lastSeq).toBe(0);
    expect(r.push(entry()).seq).toBe(1);
    expect(r.push(entry()).seq).toBe(2);
    expect(r.lastSeq).toBe(2);
  });

  it('drops the oldest entries past the entry cap', () => {
    const r = new LogRing(3, 1_000_000);
    for (let i = 1; i <= 5; i++) r.push(entry({ text: `line ${i}` }));
    expect(r.read().map((e) => e.text)).toEqual(['line 3', 'line 4', 'line 5']);
    // Numbers keep counting: a reader asking "since 2" must not see old ones again.
    expect(r.read().map((e) => e.seq)).toEqual([3, 4, 5]);
  });

  it('drops the oldest entries past the byte cap', () => {
    const r = new LogRing(1_000, 25);
    r.push(entry({ text: 'a'.repeat(10) }));
    r.push(entry({ text: 'b'.repeat(10) }));
    r.push(entry({ text: 'c'.repeat(10) }));
    expect(r.read().map((e) => e.text[0])).toEqual(['b', 'c']);
  });

  it('cuts one giant entry and says how much was left out', () => {
    // A JSON dump in one log call must not evict the whole ring.
    const r = new LogRing();
    const e = r.push(entry({ text: 'x'.repeat(ENTRY_TEXT_CAP + 50) }));
    expect(e.text.startsWith('x'.repeat(ENTRY_TEXT_CAP))).toBe(true);
    expect(e.text.endsWith('(50 more characters)')).toBe(true);
    expect(e.text.length).toBeLessThan(ENTRY_TEXT_CAP + 50);
  });

  it('keeps an entry right at the cap as it is', () => {
    const r = new LogRing();
    const text = 'y'.repeat(ENTRY_TEXT_CAP);
    expect(r.push(entry({ text })).text).toBe(text);
  });

  it('reads only what came after a sequence number', () => {
    const r = new LogRing();
    for (let i = 1; i <= 4; i++) r.push(entry({ text: `${i}` }));
    expect(r.read({ sinceSeq: 2 }).map((e) => e.text)).toEqual(['3', '4']);
  });

  it('reads at or above a level', () => {
    const r = new LogRing();
    r.push(entry({ level: 'debug', text: 'd' }));
    r.push(entry({ level: 'warn', text: 'w' }));
    r.push(entry({ level: 'error', text: 'e' }));
    r.push(entry({ level: 'fault', text: 'f' }));
    expect(r.read({ level: 'warn' }).map((e) => e.text)).toEqual(['w', 'e', 'f']);
  });

  it('greps the text and the tag', () => {
    const r = new LogRing();
    r.push(entry({ text: 'Network request failed' }));
    r.push(entry({ text: 'ok', tag: 'com.acme.network:http' }));
    r.push(entry({ text: 'unrelated', tag: 'com.acme.ui' }));
    expect(r.read({ grep: /network/i }).map((e) => e.text)).toEqual([
      'Network request failed',
      'ok',
    ]);
  });

  it('reads crashes only when asked', () => {
    const r = new LogRing();
    r.push(entry({ level: 'fault', text: 'system fault' }));
    r.push(entry({ level: 'fault', source: 'crash', text: 'crashed' }));
    expect(r.read({ crashesOnly: true }).map((e) => e.text)).toEqual(['crashed']);
  });

  it('keeps the newest entries when a limit cuts the result', () => {
    const r = new LogRing();
    for (let i = 1; i <= 5; i++) r.push(entry({ text: `${i}` }));
    expect(r.read({ limit: 2 }).map((e) => e.text)).toEqual(['4', '5']);
  });

  // Product bug: `out.slice(-opts.limit)` with a limit of 0 is `slice(0)`, so
  // asking for no entries answers every entry (devices:logs passes `limit: 0`
  // straight through, as Math.min(0, 5000)); a negative limit drops the
  // oldest entries instead of answering none.
  it('answers nothing for a limit of 0 or less', () => {
    const r = new LogRing();
    for (let i = 1; i <= 3; i++) r.push(entry({ text: `${i}` }));
    expect(r.read({ limit: 0 })).toEqual([]);
    expect(r.read({ limit: -1 })).toEqual([]);
  });

  it('answers the errors after a point, newest first cut by the limit', () => {
    // What an agent's action is answered with: its own errors, not the history.
    const r = new LogRing();
    r.push(entry({ level: 'error', text: 'before' }));
    const mark = r.lastSeq;
    r.push(entry({ level: 'info', text: 'noise' }));
    r.push(entry({ level: 'error', text: 'e1' }));
    r.push(entry({ level: 'fault', source: 'crash', text: 'c1' }));
    r.push(entry({ level: 'error', text: 'e2' }));
    expect(r.errorsSince(mark).map((e) => e.text)).toEqual(['e1', 'c1', 'e2']);
    expect(r.errorsSince(mark, 2).map((e) => e.text)).toEqual(['c1', 'e2']);
  });

  it('tells subscribers of each new entry until they leave', () => {
    const r = new LogRing();
    const seen = vi.fn();
    const off = r.subscribe(seen);
    r.push(entry({ text: 'one' }));
    expect(seen).toHaveBeenCalledWith(expect.objectContaining({ text: 'one', seq: 1 }));
    off();
    r.push(entry({ text: 'two' }));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('clears entries but keeps numbering', () => {
    const r = new LogRing();
    r.push(entry());
    r.clear();
    expect(r.read()).toEqual([]);
    expect(r.push(entry()).seq).toBe(2);
  });
});

describe('parseLevel', () => {
  it('reads level names in any case', () => {
    expect(parseLevel('ERROR')).toBe('error');
    expect(parseLevel('debug')).toBe('debug');
    expect(parseLevel('fault')).toBe('fault');
  });

  it("reads 'warning' as warn", () => {
    expect(parseLevel('warning')).toBe('warn');
    expect(parseLevel('Warning')).toBe('warn');
  });

  it('answers null for anything else', () => {
    expect(parseLevel('verbose')).toBeNull();
    expect(parseLevel(3)).toBeNull();
    expect(parseLevel(undefined)).toBeNull();
  });

  // Product bug: `v in RANK` also matches Object.prototype's names, so
  // 'constructor' / 'toString' come back as a "level". The IPC then passes
  // it to LogRing.read, whose rank comparison against a function is NaN, and
  // the read silently answers no entries instead of EINVAL.
  it('does not read an inherited property name as a level', () => {
    expect(parseLevel('constructor')).toBeNull();
    expect(parseLevel('toString')).toBeNull();
  });
});

describe('formatEntry', () => {
  it('writes time, level letter, tag and text on one line', () => {
    const ts = new Date(2026, 10, 30, 16, 43, 41, 281).getTime();
    expect(formatEntry(entry({ ts, level: 'error', tag: 'com.acme.app', text: 'boom' }))).toBe(
      '16:43:41.281 E com.acme.app: boom',
    );
  });

  it('marks a crash and leaves out a missing tag', () => {
    const ts = new Date(2026, 10, 30, 9, 5, 7, 4).getTime();
    expect(formatEntry(entry({ ts, level: 'fault', source: 'crash', text: 'crashed' }))).toBe(
      '09:05:07.004 F CRASH crashed',
    );
  });
});
