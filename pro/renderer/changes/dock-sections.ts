/**
 * The Changes dock's sections and their order (decided 2026-09-24: the
 * default reads LOCAL, REMOTE, WORKTREES, MERGE REQUESTS, TASKS, STASHES,
 * TAGS; the user drags a header to reorder). The order is remembered per
 * install - a layout preference, like the dock's widths.
 */

export type DockSectionId = 'local' | 'remote' | 'worktrees' | 'mrs' | 'tasks' | 'stashes' | 'tags';

export const DEFAULT_SECTION_ORDER: readonly DockSectionId[] = [
  'local',
  'remote',
  'worktrees',
  'mrs',
  'tasks',
  'stashes',
  'tags',
];

export const SECTION_ORDER_KEY = 'double0-changes-sections';

/**
 * Parse a stored order: unknown ids and repeats drop out, and a section the
 * stored order does not know (added by a later version) takes its default
 * place - after the section it follows by default.
 */
export function decodeSectionOrder(raw: string | null): DockSectionId[] {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? '');
  } catch {
    return [...DEFAULT_SECTION_ORDER];
  }
  if (!Array.isArray(stored)) return [...DEFAULT_SECTION_ORDER];
  const order: DockSectionId[] = [];
  for (const id of stored) {
    if (DEFAULT_SECTION_ORDER.includes(id as DockSectionId) && !order.includes(id)) {
      order.push(id as DockSectionId);
    }
  }
  DEFAULT_SECTION_ORDER.forEach((id, i) => {
    if (order.includes(id)) return;
    const after = DEFAULT_SECTION_ORDER.slice(0, i)
      .reverse()
      .find((prev) => order.includes(prev));
    order.splice(after ? order.indexOf(after) + 1 : 0, 0, id);
  });
  return order;
}

/**
 * Move `id` to `targetIndex` - an insertion index that counts the moved
 * section itself (useSortableList's contract: 0 = first, length = last).
 */
export function moveSection(
  order: readonly DockSectionId[],
  id: DockSectionId,
  targetIndex: number,
): DockSectionId[] {
  const from = order.indexOf(id);
  if (from === -1) return [...order];
  const next = order.filter((s) => s !== id);
  const at = Math.max(0, Math.min(from < targetIndex ? targetIndex - 1 : targetIndex, next.length));
  next.splice(at, 0, id);
  return next;
}
