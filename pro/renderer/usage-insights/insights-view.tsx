import { useMemo, useState, type ReactNode } from 'react';
import { BarChart3, FolderPlus, RefreshCw } from 'lucide-react';
import { EmptyState } from '@renderer/components/ui/empty-state';
import type { AgentSession, Project } from '@renderer/lib/collections';
import { projectIconStyle } from '@renderer/lib/format';
import { requestNewProject } from '@renderer/lib/projects/new-project-request';
import { cn } from '@renderer/lib/utils';
import type { InsightsResult, Totals } from '../../main/usage-insights/schema';
import { Heatmap, HBar, Legend, Sparkline, StackedBars, StatTile, YearCalendar } from './charts';
import { seriesClass } from './series';
import { BudgetCell } from './budget-cell';
import { outcomeText, useSessionOutcomes } from './outcomes-store';
import {
  AGENT_LABELS,
  PERIOD_LABELS,
  TOOL_CATEGORY_LABELS,
  buildAttribution,
  buildQuery,
  folderName,
  formatDelta,
  formatDuration,
  formatTokens,
  formatUsd,
  insightsProjects,
  medianTurn,
  percent,
  projectKey,
  projectRows,
  shortDate,
  shortPath,
  toolMix,
  type Attribution,
  type InsightsFilter,
} from './insights-model';
import { refreshInsights, useIndexStatus, useInsights, useInsightsMode } from './insights-store';

const T10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';
const T11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const T12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

/**
 * The Overview's Insights:
 * token spend, API-equivalent cost and activity from the agents' own
 * logs, filtered by the Overview's project and host. Mounted only while it
 * shows (Performance budget) - nothing here runs while Sessions is up.
 */
export function InsightsView({
  projects,
  sessions,
  filter,
  onOpenSession,
}: {
  projects: Project[];
  sessions: AgentSession[];
  filter: InsightsFilter;
  onOpenSession: (s: AgentSession) => void;
}) {
  const { period } = useInsightsMode();
  const attribution = useMemo(() => buildAttribution(projects, sessions), [projects, sessions]);
  const query = useMemo(
    () => buildQuery(attribution, filter, period),
    [attribution, filter, period],
  );
  const answer = useInsights(query, true);
  const status = useIndexStatus();
  const indexing = status?.state === 'indexing';

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" data-testid="insights-view">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-6 pt-3.5">
        <div className={cn('flex items-center gap-2 text-foreground-muted', T11)}>
          <span>{PERIOD_LABELS[period]}</span>
          <span aria-hidden>·</span>
          <span>API-equivalent cost - what these tokens would cost on the API</span>
          <span className="flex-1" />
          {indexing ? (
            <span className="font-mono" data-testid="insights-indexing">
              Updating… {status.total ? `${status.done}/${status.total}` : ''}
            </span>
          ) : (
            <button
              type="button"
              onClick={refreshInsights}
              title="Read new agent activity now"
              className="flex items-center gap-1 rounded-sm px-1 hover:text-foreground"
            >
              <RefreshCw className="size-3" />
              Refresh
            </button>
          )}
        </div>
        {answer.state === 'loading' ? (
          <EmptyState
            className="flex-1 justify-center"
            icon={BarChart3}
            title="Reading agent activity"
            description="The first read goes through every Claude Code, Codex and OpenCode log on this computer. It runs in the background."
          />
        ) : answer.state === 'error' ? (
          <EmptyState
            className="flex-1 justify-center"
            icon={BarChart3}
            title={'Insights could not be read'}
            description={answer.message}
          />
        ) : filter.hostId && filter.hostId !== 'local' ? (
          <EmptyState
            className="flex-1 justify-center"
            icon={BarChart3}
            title="Not for remote hosts yet"
            description="Insights read the agents' logs on this computer. Sessions on a server come later."
          />
        ) : (
          <InsightsBody
            result={answer.result}
            attribution={attribution}
            projects={projects}
            sessions={sessions}
            onOpenSession={onOpenSession}
            showOther={answer.query.include == null}
            listed={listedProjects(answer.query.include, projects)}
          />
        )}
      </div>
    </div>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className="flex shrink-0 flex-col gap-2.5 rounded-lg border border-border bg-surface p-3"
      aria-label={title}
    >
      <header className="flex items-center gap-2">
        <h3 className={cn('font-mono font-semibold tracking-[1px] text-foreground-subtle', T10)}>
          {title.toUpperCase()}
        </h3>
        <span className="flex-1" />
        {aside}
      </header>
      {children}
    </section>
  );
}

/**
 * A list's height for `rows` rows of `rowPx`: every list keeps
 * its slots whatever the filter or period holds, so switching projects never
 * moves the sections below it.
 */
const slots = (rows: number, rowPx: number): string =>
  `calc(${rows} * ${rowPx}px * var(--ui-font-scale, 1))`;

/**
 * The projects Spend per project lists for the query a result answers:
 * every project unfiltered, else the projects the filter included.
 */
function listedProjects(include: string[] | null, projects: Project[]): string[] {
  const all = insightsProjects(projects).map((p) => p.id);
  if (include == null) return all;
  const keys = new Set(include);
  return all.filter((id) => keys.has(projectKey(id)));
}

/** Spend per project's columns: name, bar, tokens, cost, this week's budget, trend. */
const SPEND_COLS = 'minmax(0,1.4fr) minmax(0,1fr) 64px 72px 112px 60px';

/** Models kept room for: the usual number in use, so a short list leaves no gap. */
const MODEL_ROWS = 5;

/** Spend per project rows shown before the list scrolls. */
const SPEND_ROWS = 6;

const costOrTokens = (t: Totals): string =>
  t.cost > 0 ? formatUsd(t.cost) : t.unpricedTokens > 0 ? 'no price' : formatUsd(0);

function InsightsBody({
  result: r,
  attribution,
  projects,
  sessions,
  onOpenSession,
  showOther,
  listed,
}: {
  result: InsightsResult;
  attribution: Attribution;
  projects: Project[];
  sessions: AgentSession[];
  onOpenSession: (s: AgentSession) => void;
  showOther: boolean;
  /** Every project the list shows, spend or not (decided 2026-12-02). */
  listed: string[];
}) {
  const [stackBy, setStackBy] = useState<'agent' | 'model'>('agent');
  const [measure, setMeasure] = useState<'cost' | 'tokens'>('cost');
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const rows = projectRows(r, attribution);
  // Projects with no usage in the period still get a row, after the ranked ones.
  const spent = new Set(rows.map((x) => x.projectId));
  const idle = listed.filter((id) => !spent.has(id)).flatMap((id) => projectById.get(id) ?? []);
  const otherTotal = r.other.reduce((sum, o) => sum + o.cost, 0);
  const maxProject = Math.max(0, ...rows.map((x) => x.cost), otherTotal);

  // Series for the daily chart: agents, or the top four models + Other.
  const seriesNames =
    stackBy === 'agent'
      ? [...new Set(r.daily.flatMap((d) => Object.keys(d.byAgent)))].sort(
          (a, b) =>
            ['claude', 'codex', 'opencode'].indexOf(a) - ['claude', 'codex', 'opencode'].indexOf(b),
        )
      : r.models.slice(0, 4).map((m) => m.model);
  const valueOf = (t: Totals | undefined): number =>
    t ? (measure === 'cost' ? t.cost : t.tokens) : 0;
  const fmt = measure === 'cost' ? formatUsd : formatTokens;
  const daily = r.daily.map((d) => {
    const source = stackBy === 'agent' ? d.byAgent : d.byModel;
    const parts = seriesNames.map((name) => valueOf(source[name]));
    if (stackBy === 'model') {
      const rest = Object.entries(source)
        .filter(([name]) => !seriesNames.includes(name))
        .reduce((sum, [, t]) => sum + valueOf(t), 0);
      parts.push(rest);
    }
    const total = parts.reduce((a, b) => a + b, 0);
    return {
      label: d.day.slice(5),
      parts,
      tip: `${d.day} - ${fmt(total)}`,
    };
  });
  const legend = [
    ...seriesNames.map((name, i) => ({
      label: AGENT_LABELS[name] ?? name,
      series: seriesClass(i),
    })),
    ...(stackBy === 'model' && r.models.length > 4
      ? [{ label: 'Other models', series: seriesClass(4) }]
      : []),
  ];

  // What the listed double0 sessions produced (git and the open request, on demand).
  const topIds = r.topSessions.flatMap((s) => {
    const id = s.key ? attribution.sessionOf.get(s.key) : undefined;
    return id ? [id] : [];
  });
  const outcomes = useSessionOutcomes(topIds);
  const outcomeOf = (s: AgentSession | undefined): string | null =>
    s ? outcomeText(outcomes[s.id]) : null;
  const perCommit = (() => {
    let cost = 0;
    let commits = 0;
    for (const s of r.topSessions) {
      const id = s.key ? attribution.sessionOf.get(s.key) : undefined;
      const o = id ? outcomes[id] : undefined;
      if (o?.commits) {
        cost += s.cost;
        commits += o.commits;
      }
    }
    return commits > 0 ? cost / commits : null;
  })();
  const maxModelTokens = Math.max(0, ...r.models.map((m) => m.tokens));
  const mix = toolMix(r.activity.tools);
  const totalTools = mix.reduce((a, b) => a + b.count, 0);
  const turn = medianTurn(r.activity.turnHist);
  const sessionLabel = (
    key: string | null,
    agentSession: string,
  ): { label: string; session?: AgentSession } => {
    const sid = key ? attribution.sessionOf.get(key) : undefined;
    const s = sid ? sessionById.get(sid) : undefined;
    return s ? { label: s.label, session: s } : { label: `${agentSession.slice(0, 8)}…` };
  };
  const projectLabel = (key: string | null): string => {
    const pid = key ? attribution.projectOf.get(key) : undefined;
    return (pid && projectById.get(pid)?.name) ?? 'Other folders';
  };
  const projectPath = (key: string | null): string | null => {
    const pid = key ? attribution.projectOf.get(key) : undefined;
    return (pid && projectById.get(pid)?.path) || null;
  };
  // A branch counts once per project: its sessions' worktrees are folded in.
  const branchMap = new Map<
    string,
    { branch: string; project: string; cost: number; tokens: number }
  >();
  for (const b of r.activity.branches) {
    const project = projectLabel(b.key);
    const k = `${project}\u001f${b.branch}`;
    const row = branchMap.get(k) ?? { branch: b.branch, project, cost: 0, tokens: 0 };
    row.cost += b.cost;
    row.tokens += b.tokens;
    branchMap.set(k, row);
  }
  const branches = [...branchMap.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);

  return (
    <>
      <div className="grid shrink-0 grid-cols-2 gap-2 lg:grid-cols-5" data-testid="insights-totals">
        <StatTile
          label="API-EQUIVALENT COST"
          value={formatUsd(r.totals.cost)}
          delta={formatDelta(r.totals.cost, r.previous.cost)}
          hint={`Prices checked ${r.pricesChecked}${r.totals.unpricedTokens ? ` · ${formatTokens(r.totals.unpricedTokens)} tokens of models with no price` : ''}`}
        />
        <StatTile
          label="TOKENS"
          value={formatTokens(r.totals.tokens)}
          delta={formatDelta(r.totals.tokens, r.previous.tokens)}
        />
        <StatTile
          label="CACHE SAVINGS"
          value={formatUsd(r.totals.cacheSavings)}
          hint="What cache reads saved against paying the full input price"
        />
        <StatTile label="SESSIONS" value={r.sessions.toLocaleString('en-US')} />
        <StatTile label="PROMPTS" value={r.prompts.toLocaleString('en-US')} />
      </div>

      <Section title="Spend per project">
        <div
          className="flex flex-col gap-1 overflow-y-auto"
          data-testid="insights-projects"
          // Fits its rows, at most SPEND_ROWS of them (the rest scroll): a
          // reserved full-list height left a filtered view mostly empty.
          style={{ maxHeight: slots(SPEND_ROWS, 24) }}
        >
          {rows.map((row) => {
            const p = projectById.get(row.projectId);
            if (!p) return null;
            return (
              <div
                key={row.projectId}
                className={cn('grid items-center gap-3', T12)}
                style={{ gridTemplateColumns: SPEND_COLS }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden
                    style={projectIconStyle(p.color ?? null)}
                    className="flex size-4 shrink-0 items-center justify-center rounded font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-bold"
                  >
                    {p.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="truncate font-medium text-foreground">{p.name}</span>
                </span>
                <HBar value={row.cost} max={maxProject} />
                <span className="text-right font-mono text-foreground-muted">
                  {formatTokens(row.tokens)}
                </span>
                <span className="text-right font-mono font-semibold text-foreground">
                  {costOrTokens(row)}
                </span>
                <BudgetCell projectId={row.projectId} name={p.name} attribution={attribution} />
                <Sparkline values={row.spark} />
              </div>
            );
          })}
          {idle.map((p) => (
            <div
              key={p.id}
              data-testid="insights-idle-project"
              className={cn('grid items-center gap-3', T12)}
              style={{ gridTemplateColumns: SPEND_COLS }}
              title="No agent activity in this period"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  style={projectIconStyle(p.color ?? null)}
                  className="flex size-4 shrink-0 items-center justify-center rounded font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-bold opacity-60"
                >
                  {p.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="truncate text-foreground-muted">{p.name}</span>
              </span>
              <HBar value={0} max={maxProject} />
              <span className="text-right font-mono text-foreground-subtle">-</span>
              <span className="text-right font-mono text-foreground-subtle">-</span>
              <BudgetCell projectId={p.id} name={p.name} attribution={attribution} />
              <span />
            </div>
          ))}
          {showOther && r.other.length > 0 && <OtherFolders other={r.other} max={maxProject} />}
        </div>
      </Section>

      <Section
        title="Daily"
        aside={
          <span className={cn('flex items-center gap-1 font-mono', T10)}>
            <Toggle on={measure === 'cost'} onClick={() => setMeasure('cost')}>
              Cost
            </Toggle>
            <Toggle on={measure === 'tokens'} onClick={() => setMeasure('tokens')}>
              Tokens
            </Toggle>
            <span className="mx-1 text-border-strong">|</span>
            <Toggle on={stackBy === 'agent'} onClick={() => setStackBy('agent')}>
              By agent
            </Toggle>
            <Toggle on={stackBy === 'model'} onClick={() => setStackBy('model')}>
              By model
            </Toggle>
          </span>
        }
      >
        <Legend items={legend} />
        <StackedBars data={daily} format={fmt} />
      </Section>

      <div className="grid shrink-0 gap-3 lg:grid-cols-2">
        <Section title="Models">
          <div className="flex flex-col gap-1.5" style={{ minHeight: slots(MODEL_ROWS, 24) }}>
            {r.models.slice(0, MODEL_ROWS).map((m, i) => (
              <div
                key={m.model}
                className={cn('grid items-center gap-2', T12)}
                style={{ gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,1fr) 56px 64px' }}
              >
                <span
                  className="truncate font-mono text-foreground"
                  title={`${m.model} · ${m.agents.map((a) => AGENT_LABELS[a] ?? a).join(', ')}`}
                >
                  {m.model}
                </span>
                <HBar value={m.tokens} max={maxModelTokens} series={i < 4 ? i : 4} />
                <span className="text-right font-mono text-foreground-muted">
                  {formatTokens(m.tokens)}
                </span>
                <span className="text-right font-mono text-foreground">{costOrTokens(m)}</span>
              </div>
            ))}
          </div>
          <p className={cn('text-foreground-muted', T11)}>
            Subagents: {percent(r.subagent.tokens, r.totals.tokens)}% of tokens (
            {formatUsd(r.subagent.cost)})
          </p>
          {r.suggestions.slice(0, 3).map((g) => (
            <p
              key={`${g.kind}-${g.model}`}
              data-testid="insights-suggestion"
              className={cn('rounded-md bg-accent px-2 py-1.5 text-accent-foreground', T11)}
              title="An estimate: the same tokens priced on the other model - it would not use exactly as many"
            >
              {g.kind === 'subagents' ? 'Subagents' : 'Main agents'} on{' '}
              <span className="font-mono">{g.model}</span> cost {formatUsd(g.cost)}; on{' '}
              <span className="font-mono">{g.alt}</span> about {formatUsd(g.altCost)} (save{' '}
              {formatUsd(g.cost - g.altCost)}).
            </p>
          ))}
        </Section>

        <Section
          title="Top sessions"
          aside={
            perCommit != null && (
              <span
                className={cn('font-mono text-foreground-subtle', T10)}
                title="Over the listed sessions with a recorded start"
              >
                {formatUsd(perCommit)} per commit
              </span>
            )
          }
        >
          <div
            className="flex flex-col gap-0.5"
            data-testid="insights-top-sessions"
            style={{ minHeight: slots(10, 30) }}
          >
            {r.topSessions.map((s) => {
              const { label, session } = sessionLabel(s.key, s.session);
              const content = (
                <>
                  <span className="truncate font-medium text-foreground">{label}</span>
                  <span
                    className="truncate text-foreground-muted"
                    title={outcomeOf(session) ?? undefined}
                  >
                    {projectLabel(s.key)}
                    {outcomeOf(session) && (
                      <span className="font-mono text-foreground-subtle">
                        {' '}
                        · {outcomeOf(session)}
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-primary">{AGENT_LABELS[s.agent]}</span>
                  <span className="text-right font-mono font-semibold text-foreground">
                    {costOrTokens(s)}
                  </span>
                </>
              );
              const cls = cn('grid items-center gap-2 rounded-md px-1.5 py-1 text-left', T12);
              const cols = { gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,1fr) auto 64px' };
              return session ? (
                <button
                  key={`${s.agent}-${s.session}`}
                  type="button"
                  onClick={() => onOpenSession(session)}
                  className={cn(cls, 'hover:bg-muted/50')}
                  style={cols}
                >
                  {content}
                </button>
              ) : (
                <div
                  key={`${s.agent}-${s.session}`}
                  className={cls}
                  style={cols}
                  title="Not a double0 session"
                >
                  {content}
                </div>
              );
            })}
          </div>
        </Section>
      </div>

      <CacheSection r={r} label={(key, agentSession) => sessionLabel(key, agentSession).label} />

      <Section title="Agent activity">
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="flex flex-col gap-1.5" style={{ minHeight: slots(8, 24) }}>
            <Label>What the agents did</Label>
            {mix.map((m, i) => (
              <div
                key={m.category}
                className={cn('grid items-center gap-2', T12)}
                style={{ gridTemplateColumns: '80px minmax(0,1fr) 48px' }}
              >
                <span className="text-foreground">{TOOL_CATEGORY_LABELS[m.category]}</span>
                <HBar value={m.count} max={mix[0]?.count ?? 0} series={i < 4 ? i : 4} />
                <span className="text-right font-mono text-foreground-muted">
                  {percent(m.count, totalTools)}%
                </span>
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-1">
            <Label>Turns</Label>
            <Fact k="Prompts" v={r.activity.prompts.toLocaleString('en-US')} />
            <Fact k="Turns" v={r.activity.turns.toLocaleString('en-US')} />
            <Fact k="Typical turn" v={turn ?? '-'} />
            <Fact k="Interrupted" v={r.activity.interrupts.toLocaleString('en-US')} />
            <Fact k="Compactions" v={r.activity.compactions.toLocaleString('en-US')} />
            <Fact k="Failed turns" v={r.activity.failures.toLocaleString('en-US')} />
            <Fact
              k="Thinking"
              v={`${percent(r.totals.reasoning, r.totals.output)}% of output · ${formatDuration(r.activity.thinkingMs)}`}
            />
            <Fact
              k="Effort"
              v={
                Object.entries(r.activity.effort)
                  .sort((a, b) => b[1] - a[1])
                  .map(
                    ([k, n]) =>
                      `${k} ${percent(
                        n,
                        Object.values(r.activity.effort).reduce((a, b) => a + b, 0),
                      )}%`,
                  )
                  .join(' · ') || '-'
              }
            />
          </div>
          <div className="flex flex-col gap-1" style={{ minHeight: slots(8, 22) }}>
            <Label>Spend per branch</Label>
            {branches.slice(0, 7).map((b) => (
              <div key={`${b.project}-${b.branch}`} className={cn('flex items-center gap-2', T12)}>
                <span
                  className="min-w-0 flex-1 truncate font-mono text-foreground"
                  title={`${b.project} · ${b.branch}`}
                >
                  {b.branch}
                </span>
                <span className="max-w-[40%] truncate text-foreground-subtle">{b.project}</span>
                <span className="font-mono text-foreground">
                  {b.cost > 0 ? formatUsd(b.cost) : formatTokens(b.tokens)}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <Label>Most-edited files</Label>
          <div className="grid min-h-[calc(10*20px*var(--ui-font-scale,1))] content-start gap-x-6 gap-y-0.5 lg:min-h-[calc(5*20px*var(--ui-font-scale,1))] lg:grid-cols-2">
            {r.activity.files.slice(0, 10).map((f) => (
              <div key={f.path} className={cn('flex items-center gap-2', T12)} title={f.path}>
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                  {shortPath(f.path, projectPath(f.key))}
                </span>
                <span className="max-w-[35%] truncate text-foreground-subtle">
                  {projectLabel(f.key)}
                </span>
                <span className="font-mono text-foreground-muted">{f.count}</span>
              </div>
            ))}
          </div>
        </div>
      </Section>

      <TimeSection r={r} />

      <Section title="Streaks and records">
        <div className="grid shrink-0 grid-cols-2 gap-2 lg:grid-cols-4">
          <StatTile
            label="CURRENT STREAK"
            value={`${r.fun.currentStreak} day${r.fun.currentStreak === 1 ? '' : 's'}`}
          />
          <StatTile label="LONGEST STREAK" value={`${r.fun.longestStreak} days`} />
          <StatTile
            label="BIGGEST DAY"
            value={r.fun.biggestDay ? formatTokens(r.fun.biggestDay.tokens) : '-'}
            hint={
              r.fun.biggestDay
                ? `${r.fun.biggestDay.day} · ${formatUsd(r.fun.biggestDay.cost)}`
                : undefined
            }
          />
          <StatTile
            label="LONGEST SESSION"
            value={r.fun.longestSession ? formatDuration(r.fun.longestSession.ms) : '-'}
            hint="Agent working time, summed over its turns"
          />
        </div>
        <Label>The last year</Label>
        <YearCalendar days={r.fun.calendar} format={formatTokens} />
        <Label>When the agents work</Label>
        <Heatmap grid={r.fun.heatmap} unit="responses" />
      </Section>
    </>
  );
}

function TimeSection({ r }: { r: InsightsResult }) {
  const t = r.time;
  if (t.since == null)
    return (
      <Section title="Time and limits">
        <p className={cn('text-foreground-muted', T12)}>
          double0 records this from now on: time waiting on you, response time, sessions running at
          once and plan limits.
        </p>
      </Section>
    );
  return (
    <Section
      title="Time and limits"
      aside={
        <span className={cn('text-foreground-subtle', T10)}>
          Recorded since {shortDate(t.since)} · only while double0 runs
        </span>
      }
    >
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <StatTile label="AGENTS WORKING" value={formatDuration(t.workingMs)} />
        <StatTile label="WAITING ON YOU" value={formatDuration(t.waitingMs)} />
        <StatTile
          label="YOUR RESPONSE TIME"
          value={t.medianResponseMs == null ? '-' : formatDuration(t.medianResponseMs)}
          hint={`Median over ${t.responses} answers`}
        />
        <StatTile
          label="MOST AT ONCE"
          value={String(t.peakParallel)}
          hint="Sessions working at the same time"
        />
      </div>
      {t.limits.length > 0 && (
        <div className="flex flex-col gap-1">
          <Label>Plan limits, as seen</Label>
          {t.limits.map((l) => (
            <div key={`${l.account}-${l.window}`} className={cn('flex items-center gap-3', T12)}>
              <span className="min-w-0 flex-1 truncate text-foreground">
                {l.label} · {l.window}
              </span>
              <Sparkline values={l.points.map((p) => p.percent)} />
              <span className="w-24 text-right font-mono text-foreground-muted">
                {l.hits
                  ? `hit ${l.hits}×`
                  : `peak ${Math.round(Math.max(...l.points.map((p) => p.percent)))}%`}
              </span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function OtherFolders({ other, max }: { other: InsightsResult['other']; max: number }) {
  const [open, setOpen] = useState(false);
  const total = other.reduce(
    (acc, o) => ({ cost: acc.cost + o.cost, tokens: acc.tokens + o.tokens }),
    { cost: 0, tokens: 0 },
  );
  return (
    <div className="mt-1 border-t border-border pt-1" data-testid="insights-other">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={cn('grid w-full items-center gap-3 rounded-sm text-left hover:bg-muted/50', T12)}
        style={{ gridTemplateColumns: SPEND_COLS }}
      >
        <span className="truncate text-foreground-muted">
          Other folders ({other.length}
          {other.length >= 8 ? '+' : ''})
        </span>
        <HBar value={total.cost} max={max} series={4} />
        <span className="text-right font-mono text-foreground-muted">
          {formatTokens(total.tokens)}
        </span>
        <span className="text-right font-mono text-foreground-muted">{formatUsd(total.cost)}</span>
        <span />
        <span />
      </button>
      {open &&
        other.map((o) => (
          <div key={o.cwd} className={cn('flex items-center gap-2 py-0.5 pl-6', T12)} title={o.cwd}>
            <span className="min-w-0 flex-1 truncate font-mono text-foreground-muted">
              {folderName(o.cwd)}
            </span>
            <span className="font-mono text-foreground-muted">{formatUsd(o.cost)}</span>
            <button
              type="button"
              onClick={() => requestNewProject(null, o.cwd)}
              className="flex items-center gap-1 rounded-sm px-1 text-primary hover:underline"
            >
              <FolderPlus className="size-3" />
              Add as project
            </button>
          </div>
        ))}
    </div>
  );
}

function Toggle({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        'rounded-sm px-1.5 py-0.5',
        on
          ? 'bg-accent font-semibold text-accent-foreground'
          : 'text-foreground-muted hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

const Label = ({ children }: { children: ReactNode }) => (
  <p className={cn('font-mono font-semibold tracking-[0.5px] text-foreground-subtle', T10)}>
    {children}
  </p>
);

const Fact = ({ k, v }: { k: string; v: string }) => (
  <div className={cn('flex items-baseline gap-2', T12)}>
    <span className="w-24 shrink-0 text-foreground-muted">{k}</span>
    <span className="min-w-0 truncate font-mono text-foreground">{v}</span>
  </div>
);

function CacheSection({
  r,
  label,
}: {
  r: InsightsResult;
  label: (key: string | null, agentSession: string) => string;
}) {
  const c = r.cache;
  return (
    <Section
      title="Cache"
      aside={
        <span className={cn('text-foreground-subtle', T10)}>
          Saved {formatUsd(r.totals.cacheSavings)} against full input price
        </span>
      }
    >
      <div className="grid gap-4 lg:grid-cols-3" style={{ minHeight: slots(5, 22) }}>
        <div className="flex flex-col gap-1">
          <Label>Read from the cache</Label>
          <span className="font-mono text-[length:calc(18px*var(--ui-font-scale,1))] font-semibold text-foreground">
            {c.hitRate == null ? '-' : `${Math.round(c.hitRate * 100)}%`}
          </span>
          <span className={cn('text-foreground-muted', T11)}>of all input, per day:</span>
          <Sparkline
            values={c.daily.map((d) => (d.hitRate ?? 0) * 100)}
            width={200}
            height={28}
            fit
          />
        </div>
        <div className="flex flex-col gap-1 lg:col-span-2" data-testid="insights-cache-waste">
          <Label>Writing more than reading</Label>
          {c.wasteful.length === 0 ? (
            <p className={cn('text-foreground-muted', T12)}>
              No session keeps paying for cache writes it does not read back.
            </p>
          ) : (
            c.wasteful.map((w) => (
              <div
                key={`${w.agent}-${w.session}`}
                className={cn('flex items-center gap-2', T12)}
                title="Restarted or compacted often: each write costs more than plain input"
              >
                <span className="min-w-0 flex-1 truncate text-foreground">
                  {label(w.key, w.session)}
                </span>
                <span className="font-mono text-foreground-muted">
                  wrote {formatTokens(w.writes)}, read {formatTokens(w.reads)}
                </span>
                <span className="w-16 text-right font-mono text-foreground">
                  +{formatUsd(w.writeCost)}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </Section>
  );
}
