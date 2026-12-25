import { ms } from '@renderer/lib/format';

// The saved commands' order in the Commands dock: the user's drag order
// (ascending sortOrder), the oldest first among ties. Pure, for its test.

type Orderable = { id: string; sortOrder: number; createdAt: Date };

/** The dock's display order. */
export function sortCommands<T extends Orderable>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.sortOrder - b.sortOrder || ms(a.createdAt) - ms(b.createdAt));
}

/** The sortOrder that puts a new command after every one of its project. */
export function nextCommandSortOrder(rows: readonly { sortOrder: number }[]): number {
  return rows.length ? Math.max(...rows.map((r) => r.sortOrder)) + 1 : 0;
}

/**
 * The writes that drop `draggedId` at `targetIndex` of `sorted` (0 = first,
 * length = last; the index counts the dragged row itself - `useSortableList`'s
 * semantics): every row renumbered to its new position, only the ones whose
 * number moves returned. Renumbering, never a midpoint: rows older than the
 * column all share 0, and a list is a handful of rows. Empty when nothing moves.
 */
export function commandReorderWrites(
  sorted: readonly Orderable[],
  draggedId: string,
  targetIndex: number,
): { id: string; sortOrder: number }[] {
  const from = sorted.findIndex((c) => c.id === draggedId);
  if (from === -1 || targetIndex === from || targetIndex === from + 1) return [];
  const rest = sorted.filter((c) => c.id !== draggedId);
  const gap = Math.max(
    0,
    Math.min(rest.length, targetIndex > from ? targetIndex - 1 : targetIndex),
  );
  const next = [...rest.slice(0, gap), sorted[from], ...rest.slice(gap)];
  return next.flatMap((c, i) => (c.sortOrder === i ? [] : [{ id: c.id, sortOrder: i }]));
}
