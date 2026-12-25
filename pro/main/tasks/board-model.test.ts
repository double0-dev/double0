import { describe, expect, it } from 'vitest';
import {
  appendSortOrder,
  columnByName,
  DEFAULT_BOARD_NAME,
  DEFAULT_COLUMNS,
  defaultBoardSeed,
  nextTaskNumber,
  pickDefaultBoard,
} from './board-model';

// The board rules the Tasks tool and `d0 tasks` share: a board
// either side seeds, numbers or picks must come out the same.

describe('the default board seed', () => {
  it('is "Board" at 1 with Backlog / In Progress / Review / Done at 1..4', () => {
    let n = 0;
    const seed = defaultBoardSeed({
      projectId: 'p',
      newId: () => `id-${++n}`,
    });
    expect(seed.board).toEqual({
      id: 'id-1',
      projectId: 'p',
      name: DEFAULT_BOARD_NAME,
      sortOrder: 1,
    });
    expect(seed.columns).toEqual([
      { id: 'id-2', boardId: 'id-1', name: 'Backlog', color: '#a1a1aa', sortOrder: 1 },
      { id: 'id-3', boardId: 'id-1', name: 'In Progress', color: '#a8c945', sortOrder: 2 },
      { id: 'id-4', boardId: 'id-1', name: 'Review', color: '#fbbf24', sortOrder: 3 },
      { id: 'id-5', boardId: 'id-1', name: 'Done', color: '#34d399', sortOrder: 4 },
    ]);
    expect(DEFAULT_COLUMNS).toHaveLength(4);
  });
});

describe('the project board when a race seeded two', () => {
  it('is the lowest sortOrder, then the oldest, then the lowest id - whatever the input order', () => {
    const a = { id: 'b', sortOrder: 1, createdAt: '2026-11-25T10:00:00Z' };
    const b = { id: 'a', sortOrder: 1, createdAt: '2026-11-25T10:00:00Z' };
    const c = { id: 'c', sortOrder: 1, createdAt: '2026-11-25T09:00:00Z' };
    const d = { id: 'd', sortOrder: 0, createdAt: '2026-11-25T11:00:00Z' };
    expect(pickDefaultBoard([a, b])?.id).toBe('a');
    expect(pickDefaultBoard([b, a])?.id).toBe('a');
    expect(pickDefaultBoard([a, b, c])?.id).toBe('c');
    expect(pickDefaultBoard([a, b, c, d])?.id).toBe('d');
    expect(pickDefaultBoard([])).toBeNull();
  });
});

describe('ticket numbers and order', () => {
  it('numbers max + 1 over every card, legacy 0 rows included', () => {
    expect(nextTaskNumber([])).toBe(1);
    expect(nextTaskNumber([{ number: 0 }, { number: 0 }])).toBe(1);
    expect(nextTaskNumber([{ number: 3 }, { number: 9 }, { number: 2 }])).toBe(10);
  });

  it('appends one past the largest sortOrder', () => {
    expect(appendSortOrder([])).toBe(1);
    expect(appendSortOrder([{ sortOrder: -2 }, { sortOrder: 2.5 }])).toBe(3.5);
  });
});

describe('a column by its text', () => {
  const cols = [{ name: 'Backlog' }, { name: 'In Progress' }, { name: 'Done' }];
  it('ignores case and extra spaces', () => {
    expect(columnByName(cols, '  in   progress ')).toEqual({ column: cols[1] });
  });
  it('lists the valid names for an unknown or ambiguous one', () => {
    expect(columnByName(cols, 'Doing')).toEqual({
      error: 'unknown',
      names: ['Backlog', 'In Progress', 'Done'],
    });
    expect(columnByName([...cols, { name: 'done' }], 'DONE')).toMatchObject({ error: 'ambiguous' });
  });
});
