import { describe, expect, it } from 'vitest';
import { settled, SETTLE_DEFAULTS } from './settle';

const T0 = 1_000;

describe('settled', () => {
  it('stops once frames stop for the quiet time', () => {
    // An animation that ended: frames up to 400 ms, then nothing.
    const frames = [T0 + 50, T0 + 200, T0 + 400];
    expect(settled(frames, T0, T0 + 600)).toBe(false);
    expect(settled(frames, T0, T0 + 400 + SETTLE_DEFAULTS.quietMs)).toBe(true);
  });

  it('stops on a trickle - a blinking caret never goes quiet', () => {
    // A caret blinks every 500 ms: the gaps never reach the cap's silence,
    // and waiting for it ran every tap into the 5 s limit.
    const caret = [T0 + 100, T0 + 200, T0 + 250, T0 + 700, T0 + 1_200];
    expect(settled(caret, T0, T0 + 1_250)).toBe(true);
  });

  it('keeps waiting while the screen still animates', () => {
    const busy = Array.from({ length: 40 }, (_, i) => T0 + i * 16);
    expect(settled(busy, T0, T0 + 640)).toBe(false);
  });

  it('says nothing changed when no frame comes in time, and never waits past the cap', () => {
    expect(settled([], T0, T0 + 1_000)).toBe(false);
    expect(settled([], T0, T0 + SETTLE_DEFAULTS.firstFrameMs)).toBe(true);
    const endless = Array.from({ length: 300 }, (_, i) => T0 + i * 10);
    expect(settled(endless, T0, T0 + SETTLE_DEFAULTS.maxMs)).toBe(true);
  });
});
