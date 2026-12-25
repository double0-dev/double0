import { useCallback } from 'react';
import {
  CHANGES_TASKS_VIEW_KEY,
  decodeViewMap,
  viewFor,
  type ChangesTasksView,
} from './changes-view';
import { TASKS_SOURCE_KEY, decodeSourceMap } from './source-memory';
import { usePersistedState } from '@renderer/lib/use-persisted-state';

/**
 * The project's TASKS-section view (lib/tasks/changes-view.ts), live across
 * every mounted reader: the dock section edits it, and the workspace chrome
 * reads it to keep the Jira feeds syncing while Changes shows them.
 */
export function useChangesTasksView(
  projectId: string | null,
): [ChangesTasksView | null, (next: ChangesTasksView) => void] {
  const [views, setViews] = usePersistedState(CHANGES_TASKS_VIEW_KEY, decodeViewMap, (v) =>
    JSON.stringify(v),
  );
  // The Tasks window's own board choice seeds a project never set up here.
  const [sources] = usePersistedState(TASKS_SOURCE_KEY, decodeSourceMap, (v) => JSON.stringify(v));
  const view = projectId ? viewFor(views, projectId, sources[projectId] ?? 'local') : null;
  const setView = useCallback(
    (next: ChangesTasksView) => {
      if (projectId) setViews((prev) => ({ ...prev, [projectId]: next }));
    },
    [projectId, setViews],
  );
  return [view, setView];
}
