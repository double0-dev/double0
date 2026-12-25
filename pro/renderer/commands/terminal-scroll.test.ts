import { describe, expect, it } from 'vitest';
import { isScrolledUp } from './terminal-scroll';

describe('isScrolledUp', () => {
  it('reads a view above the newest line as scrolled up', () => {
    expect(isScrolledUp({ type: 'normal', baseY: 120, viewportY: 80 })).toBe(true);
  });

  it('reads the view at the end as not scrolled', () => {
    expect(isScrolledUp({ type: 'normal', baseY: 120, viewportY: 120 })).toBe(false);
  });

  it('never offers the arrow over a full-screen program', () => {
    // The alternate screen has no scrollback to come back from.
    expect(isScrolledUp({ type: 'alternate', baseY: 0, viewportY: 0 })).toBe(false);
  });
});
