/**
 * Pointer and wheel input in the device tab, pure:
 * the screen's position
 * as 0..1 from its top-left, and the box the screen fits in a pane.
 */

export type Box = { left: number; top: number; width: number; height: number };

/** A pointer at (clientX, clientY) over the screen box, 0..1; null outside unless `clamp`. */
export function toDevicePoint(
  clientX: number,
  clientY: number,
  box: Box,
  clamp = false,
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0) return null;
  let x = (clientX - box.left) / box.width;
  let y = (clientY - box.top) / box.height;
  if (clamp) {
    x = Math.min(1, Math.max(0, x));
    y = Math.min(1, Math.max(0, y));
  } else if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

/**
 * The largest box of the screen's aspect that fits `avail` with `margin` on
 * each side, in whole CSS pixels (a fractional size blurs the canvas).
 */
export function fitScreen(
  avail: { width: number; height: number },
  aspect: { width: number; height: number },
  margin = 16,
): { width: number; height: number } {
  const w = Math.max(0, avail.width - margin * 2);
  const h = Math.max(0, avail.height - margin * 2);
  if (aspect.width <= 0 || aspect.height <= 0 || w === 0 || h === 0) return { width: 0, height: 0 };
  const scale = Math.min(w / aspect.width, h / aspect.height);
  return {
    width: Math.floor(aspect.width * scale),
    height: Math.floor(aspect.height * scale),
  };
}

/**
 * A scroll of the wheel as a swipe: the content follows the fingers, so
 * scrolling down (positive deltaY) is a swipe up. The distance is the
 * accumulated delta over the screen height, capped to stay on screen.
 */
export function wheelSwipe(
  deltaX: number,
  deltaY: number,
  box: { width: number; height: number },
): { from: { x: number; y: number }; to: { x: number; y: number } } | null {
  if (box.width <= 0 || box.height <= 0) return null;
  const dx = Math.max(-0.4, Math.min(0.4, -deltaX / box.width));
  const dy = Math.max(-0.4, Math.min(0.4, -deltaY / box.height));
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return null;
  const from = { x: 0.5 - dx / 2, y: 0.5 - dy / 2 };
  return { from, to: { x: from.x + dx, y: from.y + dy } };
}

/** The second finger of a pinch: the point mirrored through the screen's centre. */
export function mirrorPoint(p: { x: number; y: number }): { x: number; y: number } {
  return { x: 1 - p.x, y: 1 - p.y };
}
