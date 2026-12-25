import { describe, expect, it } from 'vitest';
import { commandReorderWrites, nextCommandSortOrder, sortCommands } from './command-order';

const row = (id: string, sortOrder: number, day: number) => ({
  id,
  sortOrder,
  createdAt: new Date(2026, 0, day),
});

describe('the saved commands order', () => {
  it('lists by the drag order, the oldest first among ties', () => {
    // Rows from before the column all read 0: they keep their old order.
    const rows = [row('c', 0, 3), row('a', 0, 1), row('z', -1, 9), row('b', 0, 2)];
    expect(sortCommands(rows).map((r) => r.id)).toEqual(['z', 'a', 'b', 'c']);
  });

  it('puts a new command last', () => {
    expect(nextCommandSortOrder([])).toBe(0);
    expect(nextCommandSortOrder([row('a', 0, 1), row('b', 4, 2)])).toBe(5);
  });

  it('moves a row down and up, renumbering only what moved', () => {
    const list = [row('a', 0, 1), row('b', 1, 2), row('c', 2, 3), row('d', 3, 4)];
    // a dropped after c (index 3 counts a itself).
    expect(commandReorderWrites(list, 'a', 3)).toEqual([
      { id: 'b', sortOrder: 0 },
      { id: 'c', sortOrder: 1 },
      { id: 'a', sortOrder: 2 },
    ]);
    // d dropped first.
    expect(commandReorderWrites(list, 'd', 0)).toEqual([
      { id: 'd', sortOrder: 0 },
      { id: 'a', sortOrder: 1 },
      { id: 'b', sortOrder: 2 },
      { id: 'c', sortOrder: 3 },
    ]);
    // b to the very end.
    expect(commandReorderWrites(list, 'b', 4)).toEqual([
      { id: 'c', sortOrder: 1 },
      { id: 'd', sortOrder: 2 },
      { id: 'b', sortOrder: 3 },
    ]);
  });

  it('writes nothing for a drop back into its own slot or an unknown row', () => {
    const list = [row('a', 0, 1), row('b', 1, 2)];
    expect(commandReorderWrites(list, 'a', 0)).toEqual([]);
    expect(commandReorderWrites(list, 'a', 1)).toEqual([]);
    expect(commandReorderWrites(list, 'x', 0)).toEqual([]);
  });

  it('orders rows that all share the old 0 default', () => {
    // A midpoint between two 0s would be 0 again - the drop would do nothing.
    const list = [row('a', 0, 1), row('b', 0, 2), row('c', 0, 3)];
    const writes = commandReorderWrites(list, 'c', 0);
    const moved = sortCommands(
      list.map((r) => ({ ...r, ...writes.find((w) => w.id === r.id) })),
    ).map((r) => r.id);
    expect(moved).toEqual(['c', 'a', 'b']);
  });
});
