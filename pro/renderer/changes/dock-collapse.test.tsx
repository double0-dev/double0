import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_COLLAPSE,
  DOCK_COLLAPSE_KEY,
  decodeCollapseMap,
  toggleFolder,
  toggleSection,
  useDockCollapse,
} from './dock-collapse';

describe('decodeCollapseMap', () => {
  it('falls back to an empty map on corrupt storage', () => {
    expect(decodeCollapseMap(null)).toEqual({});
    expect(decodeCollapseMap('nope')).toEqual({});
    expect(decodeCollapseMap('[]')).toEqual({});
  });

  it('drops unknown section ids, repeats and non-string folders', () => {
    const raw = JSON.stringify({
      p1: { sections: ['tags', 'bogus', 'tags', 'local'], folders: ['feature', 3, 'feature'] },
      p2: 'broken',
    });
    expect(decodeCollapseMap(raw)).toEqual({
      p1: { sections: ['tags', 'local'], folders: ['feature'] },
    });
  });
});

describe('toggles', () => {
  it('flips a section and a folder in and out', () => {
    const closed = toggleSection(DEFAULT_COLLAPSE, 'local');
    expect(closed.sections).toEqual(['tags', 'local']);
    expect(toggleSection(closed, 'tags').sections).toEqual(['local']);
    const folder = toggleFolder(DEFAULT_COLLAPSE, 'feature/ui');
    expect(folder.folders).toEqual(['feature/ui']);
    expect(toggleFolder(folder, 'feature/ui').folders).toEqual([]);
  });
});

describe('useDockCollapse', () => {
  beforeEach(() => localStorage.clear());

  it('keeps each project its own state and survives a remount', () => {
    // The bug: the dock held this in useState, so leaving the Changes tool
    // and coming back reopened every section the user had closed.
    const a = renderHook(() => useDockCollapse('project-a'));
    expect(a.result.current[0]).toEqual(DEFAULT_COLLAPSE);
    act(() => a.result.current[1]((prev) => toggleSection(prev, 'remote')));
    act(() => a.result.current[1]((prev) => toggleFolder(prev, 'feature')));
    expect(a.result.current[0]).toEqual({ sections: ['tags', 'remote'], folders: ['feature'] });
    a.unmount();

    const again = renderHook(() => useDockCollapse('project-a'));
    expect(again.result.current[0]).toEqual({ sections: ['tags', 'remote'], folders: ['feature'] });

    const b = renderHook(() => useDockCollapse('project-b'));
    expect(b.result.current[0]).toEqual(DEFAULT_COLLAPSE);
    expect(JSON.parse(localStorage.getItem(DOCK_COLLAPSE_KEY) ?? '{}')).toHaveProperty('project-a');
  });
});
