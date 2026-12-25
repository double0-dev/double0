import { describe, expect, it } from 'vitest';
import { fitScreen, mirrorPoint, toDevicePoint, wheelSwipe } from './device-input';

const BOX = { left: 100, top: 50, width: 200, height: 400 };

describe('toDevicePoint', () => {
  it('maps a pointer over the screen to 0..1 from its top-left', () => {
    expect(toDevicePoint(150, 150, BOX)).toEqual({ x: 0.25, y: 0.25 });
    expect(toDevicePoint(100, 50, BOX)).toEqual({ x: 0, y: 0 });
    expect(toDevicePoint(300, 450, BOX)).toEqual({ x: 1, y: 1 });
  });

  it('answers null outside the screen', () => {
    // A press on the bezel or the pane's margin is no touch.
    expect(toDevicePoint(99, 150, BOX)).toBeNull();
    expect(toDevicePoint(150, 451, BOX)).toBeNull();
  });

  it('clamps to the edge when asked, for a drag that leaves the screen', () => {
    expect(toDevicePoint(50, 600, BOX, true)).toEqual({ x: 0, y: 1 });
    expect(toDevicePoint(400, 0, BOX, true)).toEqual({ x: 1, y: 0 });
  });

  it('answers null for a box with no size', () => {
    expect(toDevicePoint(100, 50, { ...BOX, width: 0 }, true)).toBeNull();
    expect(toDevicePoint(100, 50, { ...BOX, height: -1 })).toBeNull();
  });
});

describe('fitScreen', () => {
  it('fits the aspect inside the space less the margin, in whole pixels', () => {
    // 1206 x 2622 into 400 x 600 with 16 px margins: height-bound, 568 tall.
    const r = fitScreen({ width: 400, height: 600 }, { width: 1206, height: 2622 });
    expect(r.height).toBe(568);
    expect(r.width).toBe(Math.floor((1206 * 568) / 2622));
    expect(Number.isInteger(r.width) && Number.isInteger(r.height)).toBe(true);
  });

  it('is bound by the width in a tall, narrow pane', () => {
    const r = fitScreen({ width: 232, height: 2000 }, { width: 100, height: 200 }, 16);
    expect(r).toEqual({ width: 200, height: 400 });
  });

  it('never grows past the space, even by a rounding pixel', () => {
    for (const w of [301, 333, 517]) {
      const r = fitScreen({ width: w, height: 777 }, { width: 1179, height: 2556 }, 10);
      expect(r.width).toBeLessThanOrEqual(w - 20);
      expect(r.height).toBeLessThanOrEqual(777 - 20);
    }
  });

  it('answers zero for no space or no aspect', () => {
    expect(fitScreen({ width: 20, height: 600 }, { width: 1, height: 2 })).toEqual({
      width: 0,
      height: 0,
    });
    expect(fitScreen({ width: 400, height: 600 }, { width: 0, height: 2 })).toEqual({
      width: 0,
      height: 0,
    });
  });
});

describe('wheelSwipe', () => {
  const box = { width: 200, height: 400 };

  it('swipes up for a scroll down, as content follows the fingers', () => {
    const s = wheelSwipe(0, 100, box);
    expect(s).not.toBeNull();
    expect(s!.to.y).toBeLessThan(s!.from.y);
    expect(s!.from.x).toBe(s!.to.x);
    // Centered on the screen.
    expect((s!.from.y + s!.to.y) / 2).toBeCloseTo(0.5);
  });

  it('swipes left for a scroll right', () => {
    const s = wheelSwipe(50, 0, box);
    expect(s!.to.x).toBeLessThan(s!.from.x);
  });

  it('ignores a tiny delta', () => {
    // A trackpad's resting jitter must not turn into a swipe.
    expect(wheelSwipe(1, 2, box)).toBeNull();
  });

  it('caps a long scroll so the swipe stays on screen', () => {
    const s = wheelSwipe(0, 100_000, box);
    expect(s!.from.y - s!.to.y).toBeCloseTo(0.4);
    for (const p of [s!.from, s!.to]) {
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(1);
    }
  });

  it('answers null for a box with no size', () => {
    expect(wheelSwipe(0, 100, { width: 0, height: 400 })).toBeNull();
  });
});

describe('mirrorPoint', () => {
  it('puts the second finger opposite the first through the centre', () => {
    // A pinch: the fingers move apart or together around the middle.
    expect(mirrorPoint({ x: 0.25, y: 0.75 })).toEqual({ x: 0.75, y: 0.25 });
    expect(mirrorPoint({ x: 0.5, y: 0.5 })).toEqual({ x: 0.5, y: 0.5 });
  });
});
