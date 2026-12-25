import { describe, expect, it } from 'vitest';
import {
  decodeBottomPanelOpen,
  MAX_BOTTOM_PANEL_ENTRIES,
  setBottomPanelOpenFor,
} from './bottom-panel-open';

describe('bottom panel open state per project', () => {
  it('reads a corrupt or missing value as nothing open', () => {
    expect(decodeBottomPanelOpen(null)).toEqual([]);
    expect(decodeBottomPanelOpen('{')).toEqual([]);
    expect(decodeBottomPanelOpen('"p1"')).toEqual([]);
    expect(decodeBottomPanelOpen('["p1", 3, "", "p2"]')).toEqual(['p1', 'p2']);
  });

  it('opening in one project leaves the others as they were', () => {
    const open = setBottomPanelOpenFor(['p1'], 'p2', true);
    expect(open).toEqual(['p1', 'p2']);
    expect(setBottomPanelOpenFor(open, 'p1', false)).toEqual(['p2']);
  });

  it('returns the same array when nothing changes, so no render or write follows', () => {
    const open = ['p1'];
    expect(setBottomPanelOpenFor(open, 'p1', true)).toBe(open);
    expect(setBottomPanelOpenFor(open, 'p2', false)).toBe(open);
  });

  it('drops the oldest opened project past the cap', () => {
    const full = Array.from({ length: MAX_BOTTOM_PANEL_ENTRIES }, (_, i) => `p${i}`);
    const next = setBottomPanelOpenFor(full, 'new', true);
    expect(next).toHaveLength(MAX_BOTTOM_PANEL_ENTRIES);
    expect(next[0]).toBe('p1');
    expect(next.at(-1)).toBe('new');
  });
});
