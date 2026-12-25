import type { ReactNode } from 'react';
import { Laptop, Layers, Search, Server, X } from 'lucide-react';
import type { AgentSession, Project } from '@renderer/lib/collections';
import { projectIconStyle } from '@renderer/lib/format';
import { useHosts } from '../hosts/hosts-store';
import { LOCAL_HOST, type OverviewModel, type OverviewStatus } from './overview';
import { setOverviewFilter, useOverviewFilter } from './overview-filter';
import { OVERVIEW_DOT } from './overview-status';
import { cn } from '@renderer/lib/utils';
import type { InsightsPeriod } from '../../main/usage-insights/schema';
import { PERIOD_LABELS, insightsProjects } from '../usage-insights/insights-model';
import { setInsightsMode, useInsightsMode } from '../usage-insights/insights-store';

const PERIODS: InsightsPeriod[] = ['today', '7d', '30d', 'all'];

const STATUS_ROWS: { id: OverviewStatus; label: string }[] = [
  { id: 'needs-input', label: 'Needs you' },
  { id: 'active', label: 'Working' },
  { id: 'finished', label: 'Finished' },
  { id: 'idle', label: 'Idle' },
];

/**
 * The dock while the Overview is open: an "OVERVIEW" head,
 * a filter box, then STATUS, PROJECTS and HOSTS lists - each row narrows the
 * view to its sessions, a second click on the picked row lifts it again.
 * HOSTS shows only once a session runs somewhere other than this computer.
 */
export function OverviewDockPanel({
  model,
  projects = [],
}: {
  model: OverviewModel<AgentSession, Project>;
  /** Every project: Insights lists them all, sessions or not. */
  projects?: Project[];
}) {
  const filter = useOverviewFilter();
  const hosts = useHosts();
  const searching = filter.query.trim().length > 0;
  // Insights: PERIOD instead of STATUS and the search box; the
  // project and host lists filter both views.
  const { mode, period } = useInsightsMode();
  const insights = mode === 'insights';
  // Sessions lists the projects that have sessions; Insights every project -
  // its usage outlives the sessions (decided 2026-12-02).
  const projectRows: { project: Project; count: number | null }[] = insights
    ? insightsProjects(projects).map((project) => ({ project, count: null }))
    : model.projects;

  const secLabel = (label: string): ReactNode => (
    <p className="px-2 pb-0.5 pt-2.5 font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
      {label}
    </p>
  );

  const row = ({
    key,
    active,
    lead,
    label,
    count,
    countClass,
    onClick,
  }: {
    key: string;
    active: boolean;
    lead: ReactNode;
    label: string;
    count: number | null;
    countClass?: string;
    onClick: () => void;
  }): ReactNode => (
    <button
      key={key}
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors',
        active ? 'bg-accent' : 'hover:bg-muted/50',
      )}
    >
      {lead}
      <span
        className={cn(
          'min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))]',
          active ? 'font-semibold text-accent-foreground' : 'text-foreground-muted',
        )}
      >
        {label}
      </span>
      <span
        className={cn(
          'font-mono text-[length:calc(10px*var(--ui-font-scale,1))]',
          countClass ?? 'text-foreground-subtle',
        )}
      >
        {count}
      </span>
    </button>
  );

  const allActive = filter.status === 'all';
  const showHosts = model.hosts.some((h) => h.hostId !== LOCAL_HOST);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center border-b border-border bg-surface px-3 py-2.5">
        <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
          OVERVIEW
        </span>
      </div>

      {!insights && (
        <div className="px-3 py-2">
          <div
            className={cn(
              'flex items-center gap-1.5 rounded-md border bg-input px-2 py-[5px]',
              searching ? 'border-primary' : 'border-border',
            )}
          >
            <Search
              className={cn(
                'size-3 shrink-0',
                searching ? 'text-primary' : 'text-foreground-muted',
              )}
            />
            <input
              value={filter.query}
              onChange={(e) => setOverviewFilter({ query: e.target.value })}
              onKeyDown={(e) => {
                // Esc clears the box first; an empty box lets it through.
                if (e.key === 'Escape' && filter.query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setOverviewFilter({ query: '' });
                }
              }}
              placeholder="Filter sessions…"
              aria-label="Filter sessions"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted"
            />
            {searching && (
              <button
                type="button"
                aria-label="Clear filter"
                title="Clear filter"
                onClick={() => setOverviewFilter({ query: '' })}
                className="flex size-4 shrink-0 items-center justify-center rounded text-foreground-muted transition-colors hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 pb-2">
        {insights && secLabel('PERIOD')}
        {insights &&
          PERIODS.map((p) =>
            row({
              key: `period-${p}`,
              active: period === p,
              lead: (
                <span
                  className={cn(
                    'size-[7px] shrink-0 rounded-full',
                    period === p ? 'bg-primary' : 'bg-border-strong',
                  )}
                />
              ),
              label: PERIOD_LABELS[p],
              count: null,
              onClick: () => setInsightsMode({ period: p }),
            }),
          )}
        {!insights && secLabel('STATUS')}
        {!insights &&
          row({
            key: 'all',
            active: allActive,
            lead: (
              <Layers
                className={cn(
                  'size-3 shrink-0',
                  allActive ? 'text-primary' : 'text-foreground-muted',
                )}
              />
            ),
            label: 'All sessions',
            count: model.total,
            onClick: () => setOverviewFilter({ status: 'all' }),
          })}
        {!insights &&
          STATUS_ROWS.map(({ id, label }) => {
            const count = model.statusCounts[id];
            const waiting = id === 'needs-input' && count > 0;
            return row({
              key: id,
              active: filter.status === id,
              lead: <span className={cn('size-[7px] shrink-0 rounded-full', OVERVIEW_DOT[id])} />,
              label,
              count,
              countClass: waiting ? 'font-bold text-warning' : undefined,
              onClick: () => setOverviewFilter({ status: filter.status === id ? 'all' : id }),
            });
          })}

        {projectRows.length > 0 && secLabel('PROJECTS')}
        {projectRows.map(({ project, count }) =>
          row({
            key: project.id,
            active: filter.projectId === project.id,
            lead: (
              <span
                aria-hidden
                style={projectIconStyle(project.color ?? null)}
                className="flex size-3.5 shrink-0 items-center justify-center rounded-[3px] font-mono text-[length:calc(8px*var(--ui-font-scale,1))] font-bold"
              >
                {project.name.slice(0, 1).toUpperCase()}
              </span>
            ),
            label: project.name,
            count,
            onClick: () =>
              setOverviewFilter({
                projectId: filter.projectId === project.id ? null : project.id,
              }),
          }),
        )}

        {showHosts && secLabel('HOSTS')}
        {showHosts &&
          model.hosts.map(({ hostId, count }) => {
            const local = hostId === LOCAL_HOST;
            const Icon = local ? Laptop : Server;
            return row({
              key: hostId,
              active: filter.hostId === hostId,
              lead: <Icon className="size-3 shrink-0 text-foreground-muted" />,
              label: local
                ? 'This computer'
                : (hosts.find((h) => h.id === hostId)?.label ?? 'Missing host'),
              count,
              onClick: () =>
                setOverviewFilter({ hostId: filter.hostId === hostId ? null : hostId }),
            });
          })}
      </div>
    </div>
  );
}
