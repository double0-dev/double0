import { useEffect, useMemo, type ReactNode } from 'react';
import type { AgentSession } from '@renderer/lib/collections';
import type { RailToolContext } from '@renderer/lib/extension/types';
import { useSessionDiffStats } from '@renderer/lib/session/use-session-diff-stats';
import { RailCountBadge } from '@renderer/routes/_app/-components/workspace/rail-nav';
import { buildOverview } from './overview';
import { OverviewContext, useOverviewState } from './overview-context';
import { useOverviewFilter } from './overview-filter';
import { OverviewDockPanel } from './overview-dock-panel';
import { OverviewView } from './overview-view';
import { InsightsView } from '../usage-insights/insights-view';
import { OverviewModeSwitch } from '../usage-insights/mode-switch';
import { noteOverviewShown, useInsightsMode } from '../usage-insights/insights-store';

/**
 * The Overview's model for one workspace chrome
 * (the Overview is the `railTools` pilot). Mounted by the chrome around
 * the whole workspace, so the rail bubble counts waiting sessions while the
 * Overview is closed too.
 */
export function OverviewProvider({ ctx, children }: { ctx: RailToolContext; children: ReactNode }) {
  const filter = useOverviewFilter();
  const { sessions, projects, projectOf, open, live } = ctx;
  const model = useMemo(
    () => buildOverview(sessions, projects, filter),
    [sessions, projects, filter],
  );
  const folders = useMemo(
    () => [
      ...new Set(
        model.groups
          .flatMap((g) => g.sessions)
          .map((s) => s.rootPath ?? s.worktreePath ?? projectOf(s)?.path ?? null)
          .filter((f): f is string => f != null),
      ),
    ],
    [model, projectOf],
  );
  // Diff counts only while the Overview shows (and in the live chrome).
  const stats = useSessionDiffStats(folders, live && open);
  const state = useMemo(() => ({ ctx, model, stats }), [ctx, model, stats]);
  return <OverviewContext.Provider value={state}>{children}</OverviewContext.Provider>;
}

/** The rail bubble: sessions waiting on the user, wherever they are. */
export function OverviewBadge() {
  const count = useOverviewState().model.statusCounts['needs-input'];
  return (
    <RailCountBadge
      count={count}
      tone="warning"
      label={`${count} session${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} you`}
    />
  );
}

export function OverviewPanel() {
  const { model, ctx } = useOverviewState();
  return <OverviewDockPanel model={model} projects={ctx.projects} />;
}

/**
 * The Overview's content. A click opens the session - closing the Overview so
 * it is what shows - or raises the window it lives in.
 */
export function OverviewContent() {
  const { ctx, model, stats } = useOverviewState();
  const filter = useOverviewFilter();
  const { mode } = useInsightsMode();
  useEffect(() => noteOverviewShown(), []);
  const insightsFilter = useMemo(
    () => ({ projectId: filter.projectId, hostId: filter.hostId }),
    [filter.projectId, filter.hostId],
  );
  const open = (s: AgentSession): void => {
    if (!ctx.releasedIds.includes(s.id)) ctx.close();
    ctx.openSession(s);
  };
  if (mode === 'insights')
    return (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-2">
          <h2 className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-foreground">
            Usage insights
          </h2>
          <span className="flex-1" />
          <OverviewModeSwitch />
        </div>
        <InsightsView
          projects={ctx.projects}
          sessions={ctx.sessions}
          filter={insightsFilter}
          onOpenSession={open}
        />
      </div>
    );
  return (
    <OverviewView
      model={model}
      currentSessionId={ctx.currentSessionId}
      rowInfo={(s) => {
        const folder = ctx.sessionFolder(s);
        const root = ctx.sessionRootLabel(s);
        return {
          place: root
            ? { kind: 'folder', label: root, title: s.rootPath ?? root }
            : s.worktreePath
              ? {
                  kind: 'worktree',
                  label: s.worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? s.worktreePath,
                  title: s.worktreePath,
                }
              : null,
          hostId: ctx.projectOf(s)?.hostId ?? null,
          stats: (folder && stats.get(folder)) || null,
          released: ctx.releasedIds.includes(s.id),
        };
      }}
      onOpen={open}
    />
  );
}
