/**
 * Which of a pane's actions (split, open to the right, the IDE, the session's
 * changes) fit beside its tabs, pure: the tabs keep what they need on one row
 * (at least `TABS_ROOM`), each action
 * takes `ACTION_WIDTH`, and when not all fit the "⋮" menu takes a slot and
 * the actions give way in reverse `priority` order. What shows keeps its order.
 */

/** One action's width with its gap (`size-[26px]` + `gap-1`). */
export const ACTION_WIDTH = 30;
/** What the tabs and the "+" keep before any action shows. */
export const TABS_ROOM = 220;

export function fitPaneActions(
  keys: readonly string[],
  priority: readonly string[],
  width: number,
  /** What the tabs need on one row (measured); `TABS_ROOM` at least. */
  tabsRoom = TABS_ROOM,
): { shown: string[]; overflow: string[] } {
  const room = width - tabsRoom - 12;
  if (keys.length * ACTION_WIDTH <= room) return { shown: [...keys], overflow: [] };
  const slots = Math.max(0, Math.floor((room - ACTION_WIDTH) / ACTION_WIDTH));
  const ranked = [
    ...priority.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !priority.includes(k)),
  ];
  const keep = new Set(ranked.slice(0, slots));
  return {
    shown: keys.filter((k) => keep.has(k)),
    overflow: keys.filter((k) => !keep.has(k)),
  };
}
