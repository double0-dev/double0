import { describe, expect, it } from 'vitest';
import type { UiNode } from './device-backend';
import { parseAt, resolveTarget } from './targeting';
import type { RefNode } from './ui-tree';

const at = (x: number, y: number) => ({ x: x - 0.05, y: y - 0.025, width: 0.1, height: 0.05 });
let n = 0;
const el = (node: UiNode): RefNode => ({ ref: `e${++n}`, node, depth: 0 });

function screen(): RefNode[] {
  n = 0;
  return [
    el({ role: 'Button', label: 'Sign in', id: 'login.submit', frame: at(0.5, 0.5) }),
    el({ role: 'TextField', label: 'Email', id: 'login.email', frame: at(0.5, 0.3) }),
    el({ role: 'Cell', label: 'Order 42', frame: at(0.5, 0.6) }),
    el({ role: 'Cell', label: 'Order 42', frame: at(0.5, 1.4) }),
    el({ role: 'Cell', label: 'Delete', frame: at(0.2, 0.7) }),
    el({ role: 'Cell', label: 'Delete', frame: at(0.8, 0.7) }),
    el({ role: 'Button', label: 'Pay now', enabled: false, frame: at(0.5, 0.9) }),
    el({ role: 'Cell', label: 'Archive', frame: at(0.5, 1.8) }),
    el({ role: 'StaticText', label: 'sign IN' }),
    el({ role: 'Button', label: 'Next', point: { x: 0.9, y: 0.95 }, frame: at(0.5, 0.95) }),
  ];
}
const fresh = { refsFresh: true };

describe('resolveTarget', () => {
  it('refuses a ref from an older snapshot', () => {
    // Refs are numbered per snapshot; e3 on a new screen is another element.
    const r = resolveTarget(screen(), { ref: 'e1' }, { refsFresh: false });
    expect(r).toEqual({
      ok: false,
      error: 'e1 is from an older screen - run `d0 device snapshot` again',
    });
  });

  it('refuses a ref this screen does not have', () => {
    expect(resolveTarget(screen(), { ref: 'e99' }, fresh)).toEqual({
      ok: false,
      error: 'no element e99 on this screen',
    });
  });

  it('taps a fresh ref at its point', () => {
    const r = resolveTarget(screen(), { ref: 'e2' }, fresh);
    expect(r.ok && r.point).toEqual({ x: 0.5, y: 0.3 });
  });

  it('matches an id exactly', () => {
    const r = resolveTarget(screen(), { id: 'login.submit' }, fresh);
    expect(r.ok && r.node.ref).toBe('e1');
    expect(resolveTarget(screen(), { id: 'LOGIN.SUBMIT' }, fresh).ok).toBe(false);
  });

  it('prefers an exact label over one that differs in case and spaces', () => {
    // "Sign in" is a button; "sign IN" a text that matches only loosely.
    const r = resolveTarget(screen(), { label: 'Sign in' }, fresh);
    expect(r.ok && r.node.ref).toBe('e1');
  });

  it('falls back to a label that differs only in case and spaces', () => {
    const r = resolveTarget(screen(), { label: '  email ' }, fresh);
    expect(r.ok && r.node.ref).toBe('e2');
  });

  it('lists several matches with their refs', () => {
    const r = resolveTarget(screen(), { label: 'Delete' }, fresh);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.split('\n')).toEqual([
      '2 elements match labelled "Delete" - name one by its ref:',
      '  [e5] Cell "Delete"',
      '  [e6] Cell "Delete"',
    ]);
  });

  it('takes the one match on screen when the others are scrolled away', () => {
    const r = resolveTarget(screen(), { label: 'Order 42' }, fresh);
    expect(r.ok && r.node.ref).toBe('e3');
  });

  it('refuses an element off screen with a hint to scroll', () => {
    const r = resolveTarget(screen(), { label: 'Archive' }, fresh);
    expect(!r.ok && r.error).toBe(
      '[e8] Cell "Archive" (off screen) is not on screen - scroll to it first (`d0 device swipe up`)',
    );
  });

  it('refuses a disabled element', () => {
    const r = resolveTarget(screen(), { label: 'Pay now' }, fresh);
    expect(!r.ok && r.error).toBe('[e7] Button "Pay now" (disabled) is disabled');
  });

  it('uses the activation point over the frame centre', () => {
    const r = resolveTarget(screen(), { label: 'Next' }, fresh);
    expect(r.ok && r.point).toEqual({ x: 0.9, y: 0.95 });
  });

  // Product bug: an element without any position (no frame, no point) is
  // read as "not on screen" first, so the "has no position on screen" branch
  // in targeting.ts can never be reached and the agent is told to scroll to
  // an element no scroll will bring into view.
  it('says an element without a position has none, not that it is off screen', () => {
    const r = resolveTarget(screen(), { label: 'sign IN' }, fresh);
    expect(!r.ok && r.error).toMatch(/has no position on screen/);
  });

  it('says what is missing when nothing matches or nothing is named', () => {
    expect(resolveTarget(screen(), { id: 'nope' }, fresh)).toEqual({
      ok: false,
      error: 'no element with id nope on screen - `d0 device snapshot` lists what is there',
    });
    expect(resolveTarget(screen(), {}, fresh)).toEqual({
      ok: false,
      error: 'name an element: a ref, --id or --label',
    });
  });
});

describe('parseAt', () => {
  it('reads x,y as fractions of the screen', () => {
    expect(parseAt('0.5,0.8')).toEqual({ x: 0.5, y: 0.8 });
    expect(parseAt(' 0 , 1 ')).toEqual({ x: 0, y: 1 });
    expect(parseAt('.25,.75')).toEqual({ x: 0.25, y: 0.75 });
  });

  it('refuses pixels, negatives and junk', () => {
    // An agent that sends pixels must hear so, not tap a clamped corner.
    for (const raw of ['1.5,0.5', '320,640', '-0.1,0.5', '0.5', '0.5,0.5,0.5', 'a,b', '', '1e-1,0'])
      expect(parseAt(raw)).toBeNull();
  });
});
