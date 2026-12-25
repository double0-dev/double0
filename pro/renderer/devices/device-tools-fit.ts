/**
 * Which toolbar buttons of the device tab fit, pure: a narrow pane keeps the
 * device's name readable and moves the rest behind a "⋮" menu. Buttons give
 * way in `priority` order (the last ones first); what shows keeps the
 * toolbar's own order.
 */

/** One button's width with its gap (`size-6` + `gap-1`). */
export const TOOL_WIDTH = 28;
/** Room the device's name keeps before any button (its `min-w-[7rem]` + icon and chevron). */
export const NAME_ROOM = 150;

export function fitTools<K extends string>(
  order: readonly K[],
  priority: readonly K[],
  width: number,
): { shown: K[]; overflow: K[] } {
  const room = width - NAME_ROOM - 16;
  if (order.length * TOOL_WIDTH <= room) return { shown: [...order], overflow: [] };
  // The "⋮" button takes a slot of its own.
  const slots = Math.max(0, Math.floor((room - TOOL_WIDTH) / TOOL_WIDTH));
  const ranked = [
    ...priority.filter((k) => order.includes(k)),
    ...order.filter((k) => !priority.includes(k)),
  ];
  const keep = new Set(ranked.slice(0, slots));
  return {
    shown: order.filter((k) => keep.has(k)),
    overflow: order.filter((k) => !keep.has(k)),
  };
}
