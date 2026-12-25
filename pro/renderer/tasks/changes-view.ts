/**
 * What the Changes dock's TASKS section shows, per project (design:
 * `Screen/…Changes · Tasks`, `· Tasks View`, `Label/Changes · Tasks view`). Independent of the Tasks tool
 * window: it starts on the board Tasks shows and is then remembered on its
 * own - one machine-local localStorage map, like the Tasks source memory.
 *
 * - `source`: the local board or the project's Jira board.
 * - `mode`: the board's columns (ticked ones only), or - Jira only - one JQL
 *   query's results.
 * - `columns`: ticked column ids per source; null = never picked, which shows
 *   the board's first column.
 * - `jql`: the applied query (kept while showing columns, for next time).
 */

import { sanitizeWorktreeName } from '@renderer/lib/git/branch-name';
import type { TaskSource } from './context';

export const CHANGES_TASKS_VIEW_KEY = 'double0-changes-tasks-view';

export type ChangesTasksMode = 'columns' | 'jql';

export type ChangesTasksView = {
  source: TaskSource;
  mode: ChangesTasksMode;
  columns: { local: string[] | null; jira: string[] | null };
  jql: string;
};

export const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done';

export function defaultView(source: TaskSource): ChangesTasksView {
  return { source, mode: 'columns', columns: { local: null, jira: null }, jql: DEFAULT_JQL };
}

const ids = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;

function decodeView(v: unknown): ChangesTasksView | null {
  if (typeof v !== 'object' || v == null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const source: TaskSource = o.source === 'jira' ? 'jira' : 'local';
  const cols = (typeof o.columns === 'object' && o.columns) || {};
  return {
    source,
    // JQL is a Jira query - a local source always shows columns.
    mode: o.mode === 'jql' ? 'jql' : 'columns',
    columns: {
      local: ids((cols as Record<string, unknown>).local),
      jira: ids((cols as Record<string, unknown>).jira),
    },
    jql: typeof o.jql === 'string' && o.jql.trim() ? o.jql : DEFAULT_JQL,
  };
}

/** Parse the stored map; corrupt entries fall away (they reopen on defaults). */
export function decodeViewMap(raw: string | null): Record<string, ChangesTasksView> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) return {};
    const out: Record<string, ChangesTasksView> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const view = decodeView(v);
      if (view) out[k] = view;
    }
    return out;
  } catch {
    return {};
  }
}

/** The project's view, or a fresh one on the board the Tasks window shows. */
export function viewFor(
  map: Record<string, ChangesTasksView>,
  projectId: string,
  tasksSource: TaskSource,
): ChangesTasksView {
  return map[projectId] ?? defaultView(tasksSource);
}

/** Whether JQL applies: only a Jira source can run a query. */
export const showsJql = (view: ChangesTasksView): boolean =>
  view.source === 'jira' && view.mode === 'jql';

/**
 * The ticked columns of the current source, in board order, dropping ids
 * whose column was deleted since. Never picked = the board's first column.
 */
export function visibleColumnIds(
  view: ChangesTasksView,
  boardColumnIds: readonly string[],
): string[] {
  const picked = view.columns[view.source];
  if (picked == null) return boardColumnIds.slice(0, 1);
  const set = new Set(picked);
  return boardColumnIds.filter((id) => set.has(id));
}

/** Tick or untick one column (starting from the default when never picked). */
export function toggleColumn(
  view: ChangesTasksView,
  boardColumnIds: readonly string[],
  columnId: string,
): ChangesTasksView {
  const current = visibleColumnIds(view, boardColumnIds);
  const next = current.includes(columnId)
    ? current.filter((id) => id !== columnId)
    : boardColumnIds.filter((id) => id === columnId || current.includes(id));
  return { ...view, columns: { ...view.columns, [view.source]: next } };
}

/**
 * The branch Create branch proposes for a task: `<key>-<title words>`,
 * lowercase and ref-safe, capped like every name the app coins (local tasks
 * have no key - the title alone).
 */
export function taskBranchName(key: string | null, title: string): string {
  const words = sanitizeWorktreeName(title).replace(/\./g, '-').replace(/-+/g, '-');
  const base = key ? `${key.toLowerCase()}-${words}` : words;
  return (
    sanitizeWorktreeName(base)
      .slice(0, 60)
      .replace(/[-.]+$/, '') || 'task'
  );
}

/**
 * A local branch that carries the task's key (`prod-151-…`, `feat/PROD-151`),
 * compared case-insensitively and on a word boundary so PROD-15 never
 * matches prod-151. Null = none, or a keyless local task.
 */
export function linkedBranch(key: string | null, branches: readonly string[]): string | null {
  if (!key) return null;
  const needle = key.toLowerCase();
  for (const name of branches) {
    const lower = name.toLowerCase();
    let at = lower.indexOf(needle);
    while (at !== -1) {
      const before = at === 0 ? '' : lower[at - 1];
      const after = lower[at + needle.length] ?? '';
      if (!/[a-z0-9]/.test(before) && !/[0-9]/.test(after)) return name;
      at = lower.indexOf(needle, at + 1);
    }
  }
  return null;
}
