import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, clampZoomSpot, stepZoom, zoomLabel } from './zoom';

describe('stepZoom', () => {
  it('walks the ladder one step each way from 100%', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1.1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(0.9, -1)).toBe(0.8);
  });

  it('moves an off-ladder factor to the nearer step in that direction', () => {
    // A factor that came from elsewhere (rounding, an older value) must not
    // skip a step or stay put.
    expect(stepZoom(1.2, 1)).toBe(1.25);
    expect(stepZoom(1.2, -1)).toBe(1.1);
  });

  it('stays at either end', () => {
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });
});

describe('zoomLabel', () => {
  it('reads as a whole percentage', () => {
    expect(zoomLabel(1)).toBe('100%');
    expect(zoomLabel(0.67)).toBe('67%');
    expect(zoomLabel(1.1)).toBe('110%');
  });
});

describe('clampZoomSpot', () => {
  const size = { width: 120, height: 28 };

  it('keeps a spot that fits', () => {
    expect(clampZoomSpot({ right: 12, bottom: 12 }, { width: 800, height: 600 }, size)).toEqual({
      right: 12,
      bottom: 12,
    });
  });

  it('pulls a far spot back in when the pane narrows', () => {
    // Dragged to the top-left of a wide pane, then the pane shrank: the
    // control must stay reachable, not sit off the stage.
    expect(clampZoomSpot({ right: 650, bottom: 540 }, { width: 300, height: 200 }, size)).toEqual({
      right: 176,
      bottom: 168,
    });
  });

  it('never goes past the edges, even in a stage smaller than the control', () => {
    expect(clampZoomSpot({ right: -50, bottom: -50 }, { width: 800, height: 600 }, size)).toEqual({
      right: 4,
      bottom: 4,
    });
    expect(clampZoomSpot({ right: 30, bottom: 30 }, { width: 60, height: 10 }, size)).toEqual({
      right: 4,
      bottom: 4,
    });
  });
});
