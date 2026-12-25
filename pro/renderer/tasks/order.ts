import { ms } from '@renderer/lib/format';
// Shared with main's `d0 tasks add`.
import { appendSortOrder } from '../../main/tasks/board-model';

// Pure ordering logic for the Tasks board (columns + cards), kept free of
// collection imports so it's unit-testable - the fractional-sortOrder scheme
// projects/sessions use (drag lands at the midpoint between neighbours).

type Orderable = { sortOrder: number; createdAt: Date | string };

/** Ascending manual order; insertion order as a tiebreak for equal sortOrders. */
export function sortByOrder<T extends Orderable>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return ms(a.createdAt) - ms(b.createdAt);
  });
}

/**
 * The sortOrder that lands an item between `prev` and `next` (either absent at
 * a list edge): the midpoint, or one step past the edge - a local write, no
 * renumbering of the rest.
 */
export function betweenOrder(prev: number | undefined, next: number | undefined): number {
  if (prev === undefined && next === undefined) return 1;
  if (prev === undefined) return next! - 1;
  if (next === undefined) return prev + 1;
  return (prev + next) / 2;
}

/** The sortOrder for appending to the end of an ordered list. */
export function appendOrder(items: Orderable[]): number {
  return appendSortOrder(items);
}

/** The sortOrder for prepending to the top of an ordered list. */
export function prependOrder(items: Orderable[]): number {
  return items.length ? Math.min(...items.map((i) => i.sortOrder)) - 1 : 1;
}

/**
 * The sortOrder that drops the item at `index` of `ordered` - the list as it
 * should read AFTER the move, with the moved item already at `index`. The
 * neighbours are read around that slot.
 */
export function dropOrder(ordered: Orderable[], index: number): number {
  const prev = index > 0 ? ordered[index - 1].sortOrder : undefined;
  const next = index < ordered.length - 1 ? ordered[index + 1].sortOrder : undefined;
  return betweenOrder(prev, next);
}
