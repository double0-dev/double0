import { memo } from 'react';
import { Activity, Folder, GitBranch, Monitor } from 'lucide-react';
import { HostBadge } from '../hosts/host-badge';
import { StatusDot } from '@renderer/components/status-dot';
import { EmptyState } from '@renderer/components/ui/empty-state';
import type { AgentSession, Project } from '@renderer/lib/collections';
import { projectIconStyle, relativeShort } from '@renderer/lib/format';
import { useSessionActivity } from '@renderer/lib/session/activity';
import { resolveSessionLine } from '@renderer/lib/session/activity-text';
import { isLiveSessionStatus } from '@renderer/lib/session/counts';
import { liveBandClass, sessionLiveBand } from '@renderer/lib/session/live-band';
import {
  OVERVIEW_GROUP_VISIBLE_ROWS,
  OVERVIEW_STATUSES,
  overviewStatus,
  type OverviewModel,
} from './overview';
import { resetOverviewFilter } from './overview-filter';
import { useSessionQuestion } from '@renderer/lib/session/questions';
import type { SessionDiffStats } from '@renderer/lib/session/use-session-diff-stats';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';
import { OVERVIEW_DOT } from './overview-status';
import { OverviewModeSwitch } from '../usage-insights/mode-switch';

// One row's height, scaled with the app font. A project card shows
// OVERVIEW_GROUP_VISIBLE_ROWS of them (plus the gaps between) and scrolls the
// rest - a project with forty sessions must not push every other one off the
// screen. Kept as literal class strings so Tailwind generates them.
const ROW_HEIGHT = 'h-[calc(32px*var(--ui-font-scale,1))]';
const LIST_CAP = 'max-h-[calc(5*32px*var(--ui-font-scale,1)+4*2px)]';
// The cap above is written for five rows; keep the two in step.
void (OVERVIEW_GROUP_VISIBLE_ROWS satisfies 5);

export type OverviewRowInfo = {
  /** Where the session runs, for the place column: its worktree's branch folder or subfolder. */
  place: { kind: 'worktree' | 'folder'; label: string; title: string } | null;
  /** The session's own project's host (null = this computer). */
  hostId: string | null;
  stats: SessionDiffStats | null;
  /** Lives in another window - a click raises it. */
  released: boolean;
};

/**
 * The Overview tool window's content: every listed session of
 * every project, one card per project, waiting-on-you rows first. A click
 * opens the session (or raises the window it lives in).
 */
export function OverviewView({
  model,
  rowInfo,
  currentSessionId,
  onOpen,
}: {
  model: OverviewModel<AgentSession, Project>;
  rowInfo: (s: AgentSession) => OverviewRowInfo;
  currentSessionId: string | null;
  onOpen: (s: AgentSession) => void;
}) {
  const { statusCounts } = model;
  const shown = model.groups.reduce((n, g) => n + g.sessions.length, 0);
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="overview-view">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-2">
        <h2 className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-foreground">
          {shown === model.total ? 'All sessions' : `${shown} of ${model.total} sessions`}
        </h2>
        {statusCounts.active > 0 && (
          <span className="flex items-center gap-1.5 rounded-full border border-border bg-accent px-2 py-0.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-accent-foreground">
            <span className="size-1.5 rounded-full bg-success" />
            {statusCounts.active} working
          </span>
        )}
        {statusCounts['needs-input'] > 0 && (
          <span className="flex items-center gap-1.5 rounded-full border border-warning bg-warning/10 px-2 py-0.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-warning">
            <span className="size-1.5 rounded-full bg-warning" />
            {statusCounts['needs-input']} need
            {statusCounts['needs-input'] === 1 ? 's' : ''} you
          </span>
        )}
        <span className="flex-1" />
        <OverviewModeSwitch />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 pt-3.5">
        {model.total === 0 ? (
          <EmptyState
            className="flex-1 justify-center"
            icon={Activity}
            title="No sessions"
            description="Sessions of every project show up here, with what their agents are doing."
          />
        ) : model.groups.length === 0 ? (
          <EmptyState
            className="flex-1 justify-center"
            icon={Activity}
            title="No sessions match"
            description="Nothing left under this filter."
            action={
              <button
                type="button"
                onClick={resetOverviewFilter}
                className="font-mono text-xs text-primary hover:underline"
              >
                Show all sessions
              </button>
            }
          />
        ) : (
          model.groups.map((group) => (
            <section
              key={group.project.id}
              data-testid="overview-group"
              aria-label={group.project.name}
              className="flex shrink-0 flex-col gap-0.5 rounded-lg border border-border bg-surface p-1 pb-1.5"
            >
              <header className="flex items-center gap-2 px-2.5 pb-1.5 pt-2">
                <span
                  aria-hidden
                  style={projectIconStyle(group.project.color ?? null)}
                  className="flex size-4 shrink-0 items-center justify-center rounded font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-bold"
                >
                  {group.project.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 truncate font-mono text-xs font-semibold text-foreground">
                  {group.project.name}
                </span>
                <HostBadge hostId={group.project.hostId} />
                <span className="flex-1" />
                <span className="flex shrink-0 items-center gap-2.5">
                  {OVERVIEW_STATUSES.filter((s) => group.counts[s] > 0).map((s) => (
                    <span
                      key={s}
                      className="flex items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold"
                    >
                      <span className={cn('size-1.5 rounded-full', OVERVIEW_DOT[s])} />
                      <span
                        className={s === 'needs-input' ? 'text-warning' : 'text-foreground-muted'}
                      >
                        {group.counts[s]}
                      </span>
                    </span>
                  ))}
                </span>
              </header>
              <div
                data-testid="overview-group-rows"
                className={cn(
                  'flex flex-col gap-0.5',
                  model.capGroups && cn('overflow-y-auto', LIST_CAP),
                )}
              >
                {group.sessions.map((s) => (
                  <OverviewRow
                    key={s.id}
                    session={s}
                    info={rowInfo(s)}
                    current={s.id === currentSessionId}
                    onOpen={onOpen}
                  />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * One session. Its own component so the live activity / question stores and
 * the clock re-render the row alone, never the whole view.
 */
const OverviewRow = memo(function OverviewRow({
  session,
  info,
  current,
  onOpen,
}: {
  session: AgentSession;
  info: OverviewRowInfo;
  current: boolean;
  onOpen: (s: AgentSession) => void;
}) {
  const now = useNow();
  const activity = useSessionActivity(session.id);
  const question = useSessionQuestion(session.id);
  const line = resolveSessionLine({
    status: session.status,
    activity,
    question,
    detail: session.detail,
  });
  const status = overviewStatus(session.status) ?? 'idle';
  const waiting = status === 'needs-input';
  const idle = status === 'idle';
  const PlaceIcon = info.place?.kind === 'folder' ? Folder : GitBranch;
  return (
    <button
      type="button"
      data-session-id={session.id}
      aria-current={current || undefined}
      onClick={() => onOpen(session)}
      className={cn(
        'flex shrink-0 items-center gap-3 rounded-md px-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/30',
        ROW_HEIGHT,
        waiting
          ? 'border-[1.5px] border-warning bg-warning/[0.07] hover:bg-warning/[0.12]'
          : cn('border border-transparent hover:bg-muted/50', current && 'border-primary/50'),
        !waiting && liveBandClass(sessionLiveBand(session.status)),
      )}
    >
      <StatusDot
        live={isLiveSessionStatus(session.status)}
        className={cn('size-[7px] shrink-0', OVERVIEW_DOT[status])}
      />
      <span
        title={session.label}
        className={cn(
          'w-44 shrink-0 truncate text-xs font-medium',
          idle ? 'text-foreground-muted' : 'text-foreground',
        )}
      >
        {session.label}
      </span>
      <span className="flex w-40 shrink-0 items-center gap-1 overflow-hidden">
        <HostBadge hostId={info.hostId} className="min-w-0 shrink" />
        {info.place && (
          <span
            title={info.place.title}
            className="flex min-w-0 items-center gap-1 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle"
          >
            <PlaceIcon className="size-[11px] shrink-0" />
            <span className="truncate">{info.place.label}</span>
          </span>
        )}
      </span>
      <span
        title={line?.text}
        className={cn(
          'min-w-0 flex-1 truncate text-xs',
          waiting || line?.tone === 'warning'
            ? 'font-semibold text-warning'
            : idle
              ? 'text-foreground-muted'
              : 'text-foreground',
        )}
      >
        {waiting && line ? `⚠ ${line.text}` : line?.text}
      </span>
      {info.released && (
        <Monitor className="size-3 shrink-0 text-primary" aria-label="Open in another window" />
      )}
      <span
        className={cn(
          'min-w-16 shrink-0 whitespace-nowrap font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] font-bold',
          idle ? 'text-foreground-subtle' : 'text-primary',
        )}
      >
        {session.agent}
      </span>
      <span className="flex w-20 shrink-0 items-center justify-end gap-1.5 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))]">
        {info.stats && info.stats.add + info.stats.del > 0 ? (
          <>
            <span className="text-success">+{info.stats.add}</span>
            <span className="text-destructive">-{info.stats.del}</span>
          </>
        ) : (
          <span className="text-foreground-subtle">-</span>
        )}
      </span>
      <span
        className={cn(
          'w-9 shrink-0 text-right font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))]',
          waiting ? 'font-bold text-warning' : 'text-foreground-muted',
        )}
      >
        {relativeShort(session.updatedAt, now)}
      </span>
    </button>
  );
});
