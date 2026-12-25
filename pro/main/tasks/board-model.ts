/**
 * The Tasks board's rules that both sides write by:
 * the default board a project
 * gets on first use, which board is "the" board when a race made two, the
 * next ticket number and where a card lands in a column. The renderer's
 * provider (pro/renderer/tasks/tasks-provider.tsx) seeds and numbers with
 * these, and so does main for `d0 tasks add` - so a board `d0` created reads
 * exactly like one the Tasks tool seeds. Pure, no imports.
 */

/** The board's name when it is seeded. */
export const DEFAULT_BOARD_NAME = 'Board';

/** The default board's columns. */
export const DEFAULT_COLUMNS: readonly (readonly [name: string, color: string])[] = [
  ['Backlog', '#a1a1aa'],
  ['In Progress', '#a8c945'],
  ['Review', '#fbbf24'],
  ['Done', '#34d399'],
];

type Dated = { createdAt: Date | string | number };
type Orderable = Dated & { sortOrder: number };

const time = (d: Date | string | number): number => new Date(d).getTime() || 0;

/**
 * The project's board when it has several (v1 shows one; two windows - or a
 * window and `d0` - seeding at once can make two): the lowest sortOrder, then
 * the oldest, then the lowest id - the same pick on every side, so the board
 * `d0` writes to is the one the Tasks tool shows.
 */
export function pickDefaultBoard<T extends Orderable & { id: string }>(
  boards: readonly T[],
): T | null {
  let best: T | null = null;
  for (const b of boards) {
    if (
      !best ||
      b.sortOrder < best.sortOrder ||
      (b.sortOrder === best.sortOrder &&
        (time(b.createdAt) < time(best.createdAt) ||
          (time(b.createdAt) === time(best.createdAt) && b.id < best.id)))
    )
      best = b;
  }
  return best;
}

/**
 * The rows of a freshly seeded board: "Board" at sortOrder 1 and the four
 * default columns at 1..4. Ids come from `newId`; each side stamps its own
 * times (the database's defaults in main, the window's clock in the provider).
 */
export function defaultBoardSeed(input: { projectId: string; newId: () => string }): {
  board: { id: string; projectId: string; name: string; sortOrder: number };
  columns: { id: string; boardId: string; name: string; color: string; sortOrder: number }[];
} {
  const boardId = input.newId();
  return {
    board: { id: boardId, projectId: input.projectId, name: DEFAULT_BOARD_NAME, sortOrder: 1 },
    columns: DEFAULT_COLUMNS.map(([name, color], i) => ({
      id: input.newId(),
      boardId,
      name,
      color,
      sortOrder: i + 1,
    })),
  };
}

/**
 * The next ticket number of a board: max + 1 across every card on it,
 * archived ones included, so a number is never reused while the highest
 * card exists. Legacy cards carry 0.
 */
export function nextTaskNumber(tasks: readonly { number: number }[]): number {
  let max = 0;
  for (const t of tasks) if (t.number > max) max = t.number;
  return max + 1;
}

/** The sortOrder that appends to the end of an ordered list. */
export function appendSortOrder(items: readonly { sortOrder: number }[]): number {
  if (!items.length) return 1;
  let max = -Infinity;
  for (const i of items) if (i.sortOrder > max) max = i.sortOrder;
  return max + 1;
}

/** Normalised for matching a column by its text: trimmed, single spaces, lower case. */
const columnKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The column a name means, case-insensitive (spaces collapsed); an unknown
 * or ambiguous one comes back with the valid names to list.
 */
export function columnByName<T extends { name: string }>(
  columns: readonly T[],
  name: string,
): { column: T } | { error: 'unknown' | 'ambiguous'; names: string[] } {
  const want = columnKey(name);
  const hits = columns.filter((c) => columnKey(c.name) === want);
  if (hits.length === 1) return { column: hits[0] };
  return {
    error: hits.length ? 'ambiguous' : 'unknown',
    names: columns.map((c) => c.name),
  };
}
