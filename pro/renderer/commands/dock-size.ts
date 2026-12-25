/**
 * The Commands dock's persisted size (commands-dock.tsx), shared with Pro's
 * section of the settings document (pro/renderer/settings-doc.ts).
 */

// The dock is height-resizable (top-edge drag); shared across sessions + persisted.
export const DOCK_HEIGHT_KEY = 'double0-commands-dock-height';
export const DOCK_MIN_HEIGHT = 160;
export const DOCK_MAX_HEIGHT = 720;
export const DOCK_DEFAULT_HEIGHT = 300;

export function decodeHeight(raw: string | null): number {
  const h = Number(raw);
  if (!raw || !Number.isFinite(h) || h <= 0) return DOCK_DEFAULT_HEIGHT;
  return Math.min(DOCK_MAX_HEIGHT, Math.max(DOCK_MIN_HEIGHT, h));
}

// The command list is width-resizable (its right edge); shared + persisted too.
export const LIST_WIDTH_KEY = 'double0-commands-list-width';
export const LIST_MIN_WIDTH = 200;
export const LIST_MAX_WIDTH = 640;
export const LIST_DEFAULT_WIDTH = 320;

export function decodeListWidth(raw: string | null): number {
  const w = Number(raw);
  if (!raw || !Number.isFinite(w) || w <= 0) return LIST_DEFAULT_WIDTH;
  return Math.min(LIST_MAX_WIDTH, Math.max(LIST_MIN_WIDTH, w));
}
