/**
 * Which projects have the bottom panel open - remembered per project, so
 * opening it in one project leaves every other project as it was (every
 * session of a project shares its project's state). Persisted as a JSON array
 * of project ids under `double0-workspace-bottom-panel-projects` (a project
 * window keeps its own copy through `windowChromeKey`). Machine-local view
 * memory, like the explorer's per-session state - not a setting that travels
 * or resets.
 */
export const BOTTOM_PANEL_PROJECTS_KEY = 'double0-workspace-bottom-panel-projects';

/** Entries kept at most - the oldest opened fall off first. */
export const MAX_BOTTOM_PANEL_ENTRIES = 200;

/** Stored string → the open set; corrupt or absent → nothing open. */
export function decodeBottomPanelOpen(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
}

/**
 * The open set with `projectId` opened or closed. Returns `open` itself when
 * nothing changes, so a React state setter skips the render and the write. A
 * newly opened project goes to the end; past the cap the oldest are dropped.
 */
export function setBottomPanelOpenFor(open: string[], projectId: string, value: boolean): string[] {
  const has = open.includes(projectId);
  if (has === value) return open;
  if (!value) return open.filter((k) => k !== projectId);
  const next = [...open, projectId];
  return next.length > MAX_BOTTOM_PANEL_ENTRIES
    ? next.slice(next.length - MAX_BOTTOM_PANEL_ENTRIES)
    : next;
}
