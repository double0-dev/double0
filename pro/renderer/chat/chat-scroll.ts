/**
 * Where the chat's message list scrolls when its viewport changes height - the
 * composer below it grew a line (or shrank back after a send), a card opened
 * above the box. Left alone the list keeps its `scrollTop`, so the bottom
 * edge moved and the newest lines slid under the composer. Following the
 * stream it stays at the bottom; scrolled up, the line right above the
 * composer stays where it was (the top moves instead).
 */
export function scrollTopAfterResize(p: {
  stuck: boolean;
  scrollTop: number;
  scrollHeight: number;
  oldHeight: number;
  newHeight: number;
}): number {
  const max = Math.max(0, p.scrollHeight - p.newHeight);
  if (p.stuck) return max;
  return Math.min(max, Math.max(0, p.scrollTop + p.oldHeight - p.newHeight));
}

/** How close to the bottom still counts as "at the bottom". */
export const STICK_SLACK_PX = 48;

/**
 * Whether the list follows the stream after a scroll event. A scroll the user
 * made upward (wheel, keys, scrollbar) lets go of the bottom at once, however
 * small: judged by position alone, a trackpad's first few pixels up stayed
 * inside the slack, the next re-render or resize snapped the list back down
 * and the user could not scroll up at all (2026-12-04). Reaching the bottom
 * follows again; a scroll the app made keeps whatever was decided.
 */
export function stickAfterScroll(p: {
  stuck: boolean;
  /** The user is scrolling (a wheel, key or scrollbar gesture is in progress). */
  byUser: boolean;
  /** scrollTop went down since the last scroll event (moved toward the top). */
  movedUp: boolean;
  distanceFromBottom: number;
}): boolean {
  if (p.byUser && p.movedUp) return false;
  if (p.distanceFromBottom < STICK_SLACK_PX) return true;
  return p.stuck;
}
