import { useCallback, useRef, type ReactNode } from 'react';
import type { RailToolContext } from '@renderer/lib/extension/types';
import { JiraProvider } from '../jira/jira-provider';
import { TasksProvider } from './tasks-provider';
import { useChangesTasksView } from './use-changes-tasks-view';

/**
 * The board's models around the whole workspace - the local board and the
 * Jira board it can switch to. The Changes dock's TASKS section reads both.
 */
export function TasksToolProvider({
  ctx,
  children,
}: {
  ctx: RailToolContext;
  children: ReactNode;
}) {
  // `ctx.close` is rebuilt on every chrome render; the boards' context values
  // (whose actions close the tool) must not change with it.
  const closeRef = useRef(ctx.close);
  closeRef.current = ctx.close;
  const onClose = useCallback(() => closeRef.current(), []);
  // The Changes dock's TASKS section shows the Jira board's columns while
  // Changes is open - keep the Jira feeds syncing then too (its JQL mode runs
  // its own search).
  const [changesTasksView] = useChangesTasksView(ctx.projectId);
  const jiraFeedsLive =
    ctx.open ||
    (ctx.openOverlay === 'changes' &&
      changesTasksView?.source === 'jira' &&
      changesTasksView.mode === 'columns');
  return (
    <TasksProvider
      projectId={ctx.projectId}
      projectPath={ctx.projectPath}
      open={ctx.open}
      onClose={onClose}
    >
      <JiraProvider
        projectId={ctx.projectId}
        projectPath={ctx.projectPath}
        open={jiraFeedsLive}
        onClose={onClose}
      >
        {children}
      </JiraProvider>
    </TasksProvider>
  );
}
