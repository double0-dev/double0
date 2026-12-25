import { describe, expect, it } from 'vitest';
import { CARRY_MAX_CHARS, createTabRings } from './d0-tab-rings';

// What `d0 tab output` reads: a capped ring per
// `d0 tab new` tab, escapes stripped, readable only by the session that
// opened it.

const S = 'session-a';
const T = 'session-b';

describe('the d0 tab rings', () => {
  it('keeps plain text: colours, titles and marks stripped, a split escape too', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', '\x1b]0;zsh\x07\x1b[32mready\x1b[0m on http://localhost:\x1b[1');
    r.feed('t1', 'm5173\x1b[22m\r\n\x1b]6791;done;0\x07$ ');
    expect(r.read('t1', 10, 1000)).toEqual({
      text: 'ready on http://localhost:5173\n$ ',
      gone: false,
      truncated: false,
    });
  });

  it('keeps only the last state of a line redrawn in place, and a \\r\\n split across chunks', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', 'progress 10%\rprogress 50%\rprogress 100%\r');
    r.feed('t1', '\ndone\n');
    expect(r.read('t1', 10, 1000)?.text).toBe('progress 100%\ndone');
  });

  it('holds at most its cap, the newest text', () => {
    const r = createTabRings({ capChars: 32 });
    r.open('t1', S);
    for (let i = 0; i < 20; i++) r.feed('t1', `line ${i}\n`);
    const text = r.read('t1', 100, 1000)?.text ?? '';
    expect(text.length).toBeLessThanOrEqual(32);
    expect(text.endsWith('line 19')).toBe(true);
  });

  it('answers the last N lines, within its own cap, saying when it left lines out', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', 'a\nb\nc\nd\n');
    expect(r.read('t1', 2, 1000)).toEqual({ text: 'c\nd', gone: false, truncated: true });
    expect(r.read('t1', 4, 3)).toEqual({ text: 'c\nd', gone: false, truncated: true });
  });

  it('is readable only by the session that opened it; other terminals have none', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', 'mine\n');
    r.feed('someone-elses', 'secret\n');
    expect(r.owns(S, 't1')).toBe(true);
    expect(r.owns(T, 't1')).toBe(false);
    expect(r.owns(S, 'someone-elses')).toBe(false);
    expect(r.read('someone-elses', 10, 1000)).toBeNull();
    expect(r.ofSession(S)).toEqual(['t1']);
    expect(r.ofSession(T)).toEqual([]);
  });

  it('keeps the text of a tab whose shell ended, and counts it out of the live tabs', () => {
    let t = 0;
    const r = createTabRings({ now: () => t, graceMs: 1000 });
    r.open('t1', S);
    r.open('t2', S);
    r.open('t3', S);
    r.feed('t1', 'bye\n');
    const routed = new Set(['t1', 't2']);
    expect(r.liveCount(S, (id) => routed.has(id))).toBe(3);
    r.gone('t1');
    r.feed('t1', 'after\n');
    expect(r.read('t1', 10, 100)).toEqual({ text: 'bye', gone: true, truncated: false });
    // t3 never spawned: it stops counting after the grace.
    t = 2000;
    expect(r.liveCount(S, (id) => routed.has(id))).toBe(1);
    // t2 was routed once and no more: its end was missed.
    routed.delete('t2');
    expect(r.liveCount(S, (id) => routed.has(id))).toBe(0);
  });

  it('drops the oldest ended rings first past its count', () => {
    let t = 0;
    const r = createTabRings({ maxRings: 2, now: () => t++ });
    r.open('a', S);
    r.open('b', S);
    r.gone('b');
    r.open('c', S);
    expect(r.ofSession(S)).toEqual(['a', 'c']);
  });

  it('never drops a live ring, however many there are', () => {
    let t = 0;
    const r = createTabRings({ maxRings: 2, perSession: 2, now: () => t++ });
    for (const id of ['a', 'b', 'c']) r.open(id, S);
    expect(r.ofSession(S)).toEqual(['a', 'b', 'c']);
    r.gone('a');
    r.open('d', S);
    expect(r.ofSession(S)).toEqual(['b', 'c', 'd']);
  });

  it("keeps a session's ended rings to its own count, not another session's", () => {
    let t = 0;
    const r = createTabRings({ perSession: 2, now: () => t++ });
    r.open('t1', T);
    r.gone('t1');
    for (const id of ['a', 'b', 'c']) {
      r.open(id, S);
      r.gone(id);
    }
    expect(r.ofSession(S)).toEqual(['b', 'c']);
    expect(r.ofSession(T)).toEqual(['t1']);
  });

  it('strips charset, keypad and cursor-save escapes, and DCS / APC / PM strings', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', '\x1b(B\x1b)0\x1b=\x1b>\x1b7a\x1b8\x1bPq#0;1\x1b\\b\x1b_app\x07c\x1b^pm\x1b\\d\n');
    expect(r.read('t1', 10, 1000)?.text).toBe('abcd');
  });

  it('keeps an OSC whose ST is split after its ESC, as one escape', () => {
    const r = createTabRings();
    r.open('t1', S);
    r.feed('t1', 'x\x1b]0;title\x1b');
    r.feed('t1', '\\y\n');
    expect(r.read('t1', 10, 1000)?.text).toBe('xy');
  });

  it('never carries an escape that does not end past its cap: it is read as text', () => {
    const r = createTabRings({ capChars: 1024 });
    r.open('t1', S);
    r.feed('t1', 'before\x1b]0;');
    for (let i = 0; i < 200; i++) r.feed('t1', 'z'.repeat(1000));
    r.feed('t1', '\nafter\n');
    const text = r.read('t1', 10, 100_000)?.text ?? '';
    expect(text.endsWith('after')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1024);
    expect(CARRY_MAX_CHARS).toBeLessThanOrEqual(4096);
  });
});
