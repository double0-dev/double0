import type { TaskSource } from './context';

/**
 * Which board the Tasks tool window shows, remembered per project. The window's
 * open flag survives a workspace remount (it is persisted by the host), but the
 * board choice used to live in provider state - so coming back from another
 * session's view, or after the host evicted a hidden one, silently landed the
 * user on the local board again even though they were working the Jira one.
 *
 * One localStorage key holding a projectId → source map, like
 * lib/last-project-session.ts. The provider reads it through usePersistedState,
 * so every mounted TasksProvider (each open session keeps its own) follows a
 * change live instead of keeping whatever the map said when it mounted.
 */
export const TASKS_SOURCE_KEY = 'double0-tasks-source';

const SOURCES: readonly TaskSource[] = ['local', 'jira'];

/**
 * Parse the stored map; corrupt or unknown entries just fall away. `all` was
 * a source until 2026-09-23 - it showed the very same local board, so a
 * project remembered on it opens on `local`, what it was showing anyway.
 */
export function decodeSourceMap(raw: string | null): Record<string, TaskSource> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed)
        .map(([k, v]) => [k, v === 'all' ? 'local' : v] as const)
        .filter(([, v]) => SOURCES.includes(v as TaskSource)),
    ) as Record<string, TaskSource>;
  } catch {
    // Missing or corrupt entry - every project just opens on the local board.
    return {};
  }
}

export function encodeSourceMap(map: Record<string, TaskSource>): string {
  return JSON.stringify(map);
}
