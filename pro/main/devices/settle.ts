/**
 * When the screen has settled after an action,
 * pure: frames arrive only when the display changes, so a
 * screen is settled once frames stop - or once they slow to a trickle. A
 * focused text field's caret blinks (two frames a second) and a status bar
 * clock ticks; waiting for full silence there ran every action into the cap
 * (a tap took 7.5 s, 5 of them waiting, 2026-11-30).
 */

export type SettleOptions = {
  /** No frame for this long: settled. */
  quietMs: number;
  /** No frame at all within this long after the action: nothing changed. */
  firstFrameMs: number;
  /** At most this long, whatever happens. */
  maxMs: number;
  /** A window this long with at most `trickleFrames` frames, once `minMs` passed: settled. */
  trickleWindowMs: number;
  trickleFrames: number;
  minMs: number;
};

export const SETTLE_DEFAULTS: SettleOptions = {
  quietMs: 300,
  firstFrameMs: 1_500,
  maxMs: 3_000,
  trickleWindowMs: 700,
  trickleFrames: 2,
  minMs: 600,
};

/** Whether to stop waiting, given the frame times seen since `start`. */
export function settled(
  frames: readonly number[],
  start: number,
  now: number,
  o: SettleOptions = SETTLE_DEFAULTS,
): boolean {
  const elapsed = now - start;
  if (elapsed >= o.maxMs) return true;
  if (frames.length === 0) return elapsed >= o.firstFrameMs;
  if (now - frames[frames.length - 1] >= o.quietMs) return true;
  if (elapsed < o.minMs) return false;
  const recent = frames.filter((t) => t > now - o.trickleWindowMs).length;
  return recent <= o.trickleFrames;
}
