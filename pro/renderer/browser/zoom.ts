// Page zoom of a browser tab (the toolbar's - / % / + control). Pure.

/** The steps - and + walk through, the browser-usual ladder. */
export const ZOOM_STEPS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3,
];

export const MIN_ZOOM = ZOOM_STEPS[0];
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

/**
 * The next step in `dir` from `current`. A factor between two steps moves to
 * the nearer one in that direction, never past it; at either end it stays.
 */
export function stepZoom(current: number, dir: 1 | -1): number {
  const eps = 1e-6;
  if (dir > 0) return ZOOM_STEPS.find((s) => s > current + eps) ?? MAX_ZOOM;
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--)
    if (ZOOM_STEPS[i] < current - eps) return ZOOM_STEPS[i];
  return MIN_ZOOM;
}

/** `110%` - what the toolbar shows. */
export function zoomLabel(factor: number): string {
  return `${Math.round(factor * 100)}%`;
}

/**
 * Where the floating zoom control sits: its distance from the stage's
 * bottom-right corner, so it stays in the corner as the pane resizes.
 */
export type ZoomSpot = { right: number; bottom: number };

export const DEFAULT_ZOOM_SPOT: ZoomSpot = { right: 12, bottom: 12 };

/** The gap the control always keeps from the stage's edges. */
const EDGE = 4;

/**
 * `spot` kept inside a `stage` for a control of `size`: a narrowed pane
 * pulls a control placed far from the corner back into view, never off it.
 */
export function clampZoomSpot(
  spot: ZoomSpot,
  stage: { width: number; height: number },
  size: { width: number; height: number },
): ZoomSpot {
  const maxRight = Math.max(EDGE, stage.width - size.width - EDGE);
  const maxBottom = Math.max(EDGE, stage.height - size.height - EDGE);
  return {
    right: Math.round(Math.min(Math.max(spot.right, EDGE), maxRight)),
    bottom: Math.round(Math.min(Math.max(spot.bottom, EDGE), maxBottom)),
  };
}
