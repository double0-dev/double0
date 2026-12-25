import { describe, expect, it } from 'vitest';
import { DEFAULT_SECTION_ORDER, decodeSectionOrder, moveSection } from './dock-sections';

describe('decodeSectionOrder', () => {
  it('starts on the default order', () => {
    expect(decodeSectionOrder(null)).toEqual([
      'local',
      'remote',
      'worktrees',
      'mrs',
      'tasks',
      'stashes',
      'tags',
    ]);
    expect(decodeSectionOrder('{')).toEqual([...DEFAULT_SECTION_ORDER]);
  });

  it('keeps a stored order and drops unknown ids and repeats', () => {
    const raw = JSON.stringify([
      'tags',
      'local',
      'nope',
      'local',
      'remote',
      'worktrees',
      'mrs',
      'tasks',
      'stashes',
    ]);
    expect(decodeSectionOrder(raw)).toEqual([
      'tags',
      'local',
      'remote',
      'worktrees',
      'mrs',
      'tasks',
      'stashes',
    ]);
  });

  it('puts a section the stored order lacks after the one it follows by default', () => {
    // An order saved before TASKS existed: it lands right after MERGE REQUESTS.
    const raw = JSON.stringify(['tags', 'local', 'remote', 'worktrees', 'mrs', 'stashes']);
    expect(decodeSectionOrder(raw)).toEqual([
      'tags',
      'local',
      'remote',
      'worktrees',
      'mrs',
      'tasks',
      'stashes',
    ]);
  });
});

describe('moveSection', () => {
  const ORDER = [...DEFAULT_SECTION_ORDER];

  it('moves down with an insertion index that counts the moved section', () => {
    // LOCAL dropped after WORKTREES: insertion index 3.
    expect(moveSection(ORDER, 'local', 3)).toEqual([
      'remote',
      'worktrees',
      'local',
      'mrs',
      'tasks',
      'stashes',
      'tags',
    ]);
  });

  it('moves up, and clamps to the ends', () => {
    expect(moveSection(ORDER, 'tags', 0)[0]).toBe('tags');
    expect(moveSection(ORDER, 'local', 99).at(-1)).toBe('local');
    expect(moveSection(ORDER, 'mrs', 3)).toEqual(ORDER);
  });
});
