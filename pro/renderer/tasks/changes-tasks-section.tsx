import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Bookmark,
  Bug,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  ExternalLink,
  Funnel,
  GitBranch,
  GitBranchPlus,
  SlidersHorizontal,
  SquareCheck,
  SquareKanban,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';
import { TrelloIcon } from '../integrations/brand-icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import type { Task } from '../db/collections';
import { AgentCardMark } from './agent-card-mark';
import { useGit } from '../changes/git-context';
import { useMergeRequests } from '../changes/merge-requests-context';
import { JIRA_STATUS_META, JiraContext, type JiraTicket } from '../jira/context';
import {
  DEFAULT_JQL,
  linkedBranch,
  showsJql,
  taskBranchName,
  toggleColumn,
  visibleColumnIds,
  type ChangesTasksView,
} from './changes-view';
import { TasksContext } from './context';
import { useChangesTasksView } from './use-changes-tasks-view';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import { requestOpenTool } from '@renderer/lib/workspace/open-tool';
import { cn } from '@renderer/lib/utils';
import { HoverScrollText } from '@renderer/components/hover-scroll-text';
import type { SectionHandle } from '../changes/changes-dock-panel';
import { NewBranchDialog } from '../changes/new-branch-dialog';

/** JQL results re-run on the Jira board's 45 s cadence while shown. */
const JQL_REFRESH_MS = 45_000;

/** Rows a group shows before pointing at the Tasks window for the rest. */
const GROUP_CAP = 15;

const PRESETS: { label: string; jql: string }[] = [
  { label: 'Assigned to me', jql: DEFAULT_JQL },
  { label: 'Open bugs', jql: 'issuetype = Bug AND statusCategory != Done' },
  { label: 'Updated this week', jql: 'updated >= -7d' },
];

/** One row, whichever board it came from. */
type Row = {
  id: string;
  title: string;
  /** Jira key, or null for a local task. */
  key: string | null;
  /** What the row shows in the key slot (`PROD-142`, `#41`). */
  keyLabel: string | null;
  meta: string;
  icon: LucideIcon;
  iconClass: string;
  status: { label: string; className: string } | null;
  jira: JiraTicket | null;
  task: Task | null;
};

type Group = {
  id: string;
  name: string;
  kind: 'filter' | 'local';
  color: string;
  rows: Row[];
  total: number;
};

function jiraIcon(issueType: string): { icon: LucideIcon; iconClass: string } {
  const t = issueType.toLowerCase();
  if (t.includes('bug')) return { icon: Bug, iconClass: 'text-destructive' };
  if (t.includes('story')) return { icon: Bookmark, iconClass: 'text-success' };
  return { icon: SquareCheck, iconClass: 'text-info' };
}

function jiraRow(t: JiraTicket): Row {
  return {
    id: t.key,
    title: t.summary,
    key: t.key,
    keyLabel: t.key,
    meta: [t.issueType, t.priority].filter(Boolean).join(' · '),
    ...jiraIcon(t.issueType),
    status: { label: t.status, className: JIRA_STATUS_META[t.statusCategory].chip },
    jira: t,
    task: null,
  };
}

function localRow(task: Task): Row {
  return {
    id: task.id,
    title: task.title,
    key: null,
    keyLabel: task.number > 0 ? `#${task.number}` : null,
    meta: 'Local task',
    icon: CircleDashed,
    iconClass: 'text-foreground-muted',
    status: null,
    jira: null,
    task,
  };
}

/**
 * The Changes dock's TASKS section:
 * the project's local board or
 * its Jira board - switched from the header's source chip - showing the board
 * columns the user ticked, or (Jira) one JQL query's results. A row's menu
 * creates a branch named after the task, starts a session on it, or opens it;
 * a row whose key a local branch carries shows the branch glyph and reveals
 * that branch on click. The choice is per project and leaves the Tasks window
 * as it is.
 */
export function TasksSection({
  open,
  onToggle,
  query,
  handle,
}: {
  open: boolean;
  onToggle: () => void;
  /** Drag handle props from the dock: the header reorders the section. */
  handle?: SectionHandle;
  query: string;
}) {
  const git = useGit();
  const tasks = useContext(TasksContext);
  const jira = useContext(JiraContext);
  const mrs = useMergeRequests();
  const [view, setView] = useChangesTasksView(git.projectId);
  const [viewOpen, setViewOpen] = useState(false);
  const [branchFor, setBranchFor] = useState<Row | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);

  const jiraBoard = jira?.board ?? null;
  const localCount = tasks?.totalCount ?? 0;
  const jiraCount = jira
    ? jira.columns.reduce((n, c) => n + (jira.totalsByColumn.get(c.id) ?? 0), 0)
    : 0;
  const source = view?.source ?? 'local';
  const jqlMode = view ? showsJql(view) : false;

  // --- JQL results (Jira, JQL mode) -------------------------------------------
  const [jqlResult, setJqlResult] = useState<{ tickets: JiraTicket[]; total: number } | null>(null);
  const [jqlError, setJqlError] = useState<string | null>(null);
  const auth = jira?.auth ?? null;
  const appliedJql = view?.jql ?? DEFAULT_JQL;
  const [jqlTick, setJqlTick] = useState(0);
  useEffect(() => {
    if (!jqlMode || !auth || !jiraBoard || !window.api?.jira) return;
    let alive = true;
    void window.api.jira
      .search(auth, { jql: appliedJql, projectKey: jiraBoard.projectKey, withCount: true })
      .then((r) => {
        if (!alive) return;
        if (r.result) {
          setJqlResult(r.result);
          setJqlError(null);
        } else setJqlError(r.error ?? 'The query failed.');
      });
    // Same cadence as the board's delta probe, plus the focus refresh.
    const onFocus = (): void => setJqlTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    const timer = setInterval(onFocus, JQL_REFRESH_MS);
    return () => {
      alive = false;
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [jqlMode, auth, jiraBoard, appliedJql, jqlTick]);

  // --- groups -----------------------------------------------------------------
  const boardColumns = useMemo(
    () =>
      source === 'jira'
        ? (jira?.columns ?? []).map((c) => ({
            id: c.id,
            name: c.name,
            kind: c.kind,
            color: c.color,
          }))
        : (tasks?.columns ?? []).map((c) => ({
            id: c.id,
            name: c.name,
            kind: 'local' as const,
            color: c.color,
          })),
    [source, jira?.columns, tasks?.columns],
  );
  const boardIds = boardColumns.map((c) => c.id);

  const q = query.trim().toLowerCase();
  const matches = (r: Row): boolean =>
    !q || r.title.toLowerCase().includes(q) || (r.keyLabel ?? '').toLowerCase().includes(q);

  const groups: Group[] = useMemo(() => {
    if (!view) return [];
    if (jqlMode) {
      const rows = (jqlResult?.tickets ?? []).map(jiraRow);
      return [
        {
          id: 'jql',
          name: appliedJql,
          kind: 'filter',
          color: '',
          rows,
          total: jqlResult?.total ?? rows.length,
        },
      ];
    }
    const shown = new Set(visibleColumnIds(view, boardIds));
    return boardColumns
      .filter((c) => shown.has(c.id))
      .map((c) => {
        const rows =
          source === 'jira'
            ? (jira?.cardsByColumn.get(c.id) ?? []).map((card) => jiraRow(card.ticket))
            : (tasks?.tasksByColumn.get(c.id) ?? []).map(localRow);
        const total =
          source === 'jira' ? (jira?.totalsByColumn.get(c.id) ?? rows.length) : rows.length;
        return { ...c, rows, total };
      });
    // boardIds is derived from boardColumns
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, jqlMode, jqlResult, appliedJql, boardColumns, source, jira, tasks]);

  const shownCount = groups.reduce((n, g) => n + g.rows.filter(matches).length, 0);
  const localBranches = (git.refs?.branches ?? []).map((b) => b.name);

  // --- what the section says instead of rows -----------------------------------
  // What the section says instead of rows, and where its link goes.
  let message: string | null = null;
  let link: { label: string; run: () => void } | null = null;
  const toTasks = { label: 'Open Tasks', run: () => requestOpenTool('tasks') };
  const toIntegrations = {
    label: 'Open Integrations',
    run: () => requestOpenSettings('integrations'),
  };
  if (!tasks && !jira) message = 'Tasks are not available in this window.';
  else if (source === 'jira' && !jiraBoard) {
    message = 'This project has no Jira board. Map one in Tasks, or switch to the local board.';
    link = toTasks;
  } else if (source === 'jira' && jira?.tokenOk === false) {
    message =
      'The Jira token cannot be read on this machine - reconnect in Settings › Integrations.';
    link = toIntegrations;
  } else if (source === 'local' && !tasks?.board) {
    message = 'No board picked for this project. Choose Jira or the local board in Tasks.';
    link = toTasks;
  } else if (!jqlMode && groups.length === 0) {
    message = 'No columns picked - choose some in the view options.';
    link = { label: 'View options', run: () => setViewOpen(true) };
  }

  const Chevron = open || !!q ? ChevronDown : ChevronRight;
  const sourceLabel = source === 'jira' ? (jiraBoard?.projectKey ?? 'Jira') : 'Local';

  function update(next: ChangesTasksView): void {
    setView(next);
  }

  // --- row actions ----------------------------------------------------------------
  function startSession(row: Row): void {
    if (row.jira && jira) void jira.startTicketSession(row.jira);
    else if (row.task && tasks) void tasks.createSessionFromTask(row.task);
  }
  function openRow(row: Row): void {
    if (row.jira && jira) jira.openInJira(row.jira.key);
    else if (row.task && tasks) tasks.openTask(row.task);
  }
  const defaultBranch = mrs?.context?.defaultBranch ?? null;
  const branchFrom =
    defaultBranch && git.refs?.branches.some((b) => b.name === defaultBranch)
      ? defaultBranch
      : null;

  return (
    <>
      <div className="flex w-full items-center gap-1.5 px-3 pb-1 pt-2">
        <button
          {...handle}
          type="button"
          title="Click to collapse or expand, drag to move the section"
          onClick={onToggle}
          className="flex items-center gap-1.5 text-left"
        >
          <Chevron className="size-[11px] shrink-0 text-foreground-muted" />
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
            TASKS
          </span>
          {!message && (
            <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
              {shownCount}
            </span>
          )}
        </button>
        <span className="min-w-0 flex-1" />
        {view && (tasks || jira) && (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Task source"
                  title="Switch between the local board and Jira"
                  className="flex items-center gap-[3px] rounded-sm px-[5px] py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted hover:text-foreground"
                >
                  {source === 'jira' ? (
                    <TrelloIcon className="size-2.5" />
                  ) : (
                    <SquareKanban className="size-2.5" />
                  )}
                  {sourceLabel}
                  <ChevronDown className="size-2.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] tracking-[1px] text-foreground-subtle">
                  LOCAL
                </DropdownMenuLabel>
                <DropdownMenuItem onSelect={() => update({ ...view, source: 'local' })}>
                  <SquareKanban />
                  <span className="min-w-0 flex-1 truncate">Local tasks</span>
                  <span className="font-mono text-foreground-subtle">{localCount}</span>
                </DropdownMenuItem>
                {jiraBoard && (
                  <>
                    <DropdownMenuLabel className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] tracking-[1px] text-foreground-subtle">
                      JIRA
                    </DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => update({ ...view, source: 'jira' })}>
                      <TrelloIcon className="text-info" />
                      <span className="min-w-0 flex-1 truncate">
                        {jiraBoard.projectKey}
                        {jira?.connection ? ` · ${jira.connection.site}` : ''}
                      </span>
                      <span className="font-mono text-foreground-subtle">{jiraCount}</span>
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setTimeout(() => setViewOpen(true), 0)}>
                  <SlidersHorizontal />
                  View options…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <ViewOptions
              open={viewOpen}
              onOpenChange={setViewOpen}
              view={view}
              onChange={update}
              localCount={localCount}
              jiraLabel={
                jiraBoard
                  ? `${jiraBoard.projectKey}${jira?.connection ? ` · ${jira.connection.site}` : ''}`
                  : null
              }
              jiraCount={jiraCount}
              columns={boardColumns.map((c) => ({
                ...c,
                count:
                  source === 'jira'
                    ? (jira?.totalsByColumn.get(c.id) ?? 0)
                    : (tasks?.tasksByColumn.get(c.id)?.length ?? 0),
              }))}
              previewQuery={jira?.previewQuery ?? null}
              scope={jiraBoard?.projectKey ?? null}
              projectLabel={tasks?.projectPath?.split(/[\\/]/).filter(Boolean).pop() ?? null}
            />
          </>
        )}
      </div>

      {(open || !!q) &&
        (message ? (
          <div className="flex flex-col items-start gap-1.5 px-3 pb-2 pl-[26px]">
            <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {message}
            </p>
            {link && (
              <button
                type="button"
                onClick={link.run}
                className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-primary hover:underline"
              >
                {link.label}
              </button>
            )}
          </div>
        ) : (
          <>
            {jqlMode && jqlError && (
              <p className="px-3 pb-1 pl-[26px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] leading-snug text-destructive">
                {jqlError}
              </p>
            )}
            {groups.map((g) => {
              const rows = g.rows.filter(matches);
              const visible = q ? rows : rows.slice(0, GROUP_CAP);
              return (
                <div key={g.id}>
                  <div
                    title={g.kind === 'filter' && g.id === 'jql' ? g.name : undefined}
                    className="flex items-center gap-1.5 py-1 pl-[26px] pr-3"
                  >
                    {g.kind === 'filter' ? (
                      <Funnel
                        className={cn(
                          'size-[11px] shrink-0',
                          jqlMode ? 'text-primary' : 'text-foreground-subtle',
                        )}
                      />
                    ) : (
                      <span
                        className="size-[7px] shrink-0 rounded-full"
                        style={{ backgroundColor: g.color || 'var(--foreground-subtle)' }}
                      />
                    )}
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted',
                        !jqlMode && 'uppercase tracking-[0.5px]',
                      )}
                    >
                      {g.name}
                    </span>
                    <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-subtle">
                      {g.total}
                    </span>
                  </div>
                  {visible.map((row) => (
                    <TaskRow
                      key={`${g.id}:${row.id}`}
                      row={row}
                      branch={linkedBranch(row.key, localBranches)}
                      busy={git.busy != null}
                      onReveal={(b) => void git.revealCommit(b)}
                      onCheckout={(b) => void git.checkout(b)}
                      onCreateBranch={() => {
                        setBranchFor(row);
                        setTimeout(() => setBranchOpen(true), 0);
                      }}
                      onStartSession={() => startSession(row)}
                      onOpen={() => openRow(row)}
                      openLabel={row.jira ? 'Open in Jira' : 'Open in Tasks'}
                    />
                  ))}
                  {!q && rows.length > GROUP_CAP && (
                    <p className="py-0.5 pl-[38px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                      +{rows.length - GROUP_CAP} more in Tasks
                    </p>
                  )}
                </div>
              );
            })}
          </>
        ))}

      <NewBranchDialog
        open={branchOpen}
        onOpenChange={setBranchOpen}
        from={branchFrom ? { label: branchFrom } : null}
        initialName={branchFor ? taskBranchName(branchFor.key, branchFor.title) : undefined}
        hint={
          branchFor?.key
            ? `Named after ${branchFor.key} - the key links the branch to the task.`
            : undefined
        }
        onCreate={(name, switchTo) =>
          void git.createBranch(name, switchTo, branchFrom ?? undefined)
        }
      />
    </>
  );
}

function TaskRow({
  row,
  branch,
  busy,
  onReveal,
  onCheckout,
  onCreateBranch,
  onStartSession,
  onOpen,
  openLabel,
}: {
  row: Row;
  branch: string | null;
  busy: boolean;
  onReveal: (branch: string) => void;
  onCheckout: (branch: string) => void;
  onCreateBranch: () => void;
  onStartSession: () => void;
  onOpen: () => void;
  openLabel: string;
}) {
  const Icon = row.icon;
  const subject = row.keyLabel ?? 'this task';
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          title={branch ? `${row.title} - on ${branch}` : row.title}
          data-hover-scroll-root
          onClick={branch ? () => onReveal(branch) : undefined}
          className={cn(
            'group flex items-start gap-2 py-[5px] pl-[38px] pr-3 hover:bg-muted/40',
            branch && 'cursor-pointer',
          )}
        >
          <Icon className={cn('mt-px size-3 shrink-0', row.iconClass)} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <HoverScrollText className="min-w-0 flex-1 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
                {row.title}
              </HoverScrollText>
              {row.task?.addedBy && <AgentCardMark />}
              {row.keyLabel && (
                <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-subtle">
                  {row.keyLabel}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <HoverScrollText className="min-w-0 flex-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                {branch ?? row.meta}
              </HoverScrollText>
              {row.status && (
                <span
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-px text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold',
                    row.status.className,
                  )}
                >
                  {row.status.label}
                </span>
              )}
              {branch && (
                <GitBranch
                  aria-label={`Branch ${branch}`}
                  className="size-[11px] shrink-0 text-primary"
                />
              )}
            </div>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-64">
        {branch ? (
          <ContextMenuItem disabled={busy} onSelect={() => onCheckout(branch)}>
            <GitBranch />
            {`Check out ${branch}`}
          </ContextMenuItem>
        ) : (
          <ContextMenuItem disabled={busy} onSelect={onCreateBranch}>
            <GitBranchPlus />
            {row.key ? `Create branch for ${row.key}…` : 'Create branch…'}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={onStartSession}>
          <SquareTerminal />
          {`Start a session on ${subject}…`}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onOpen}>
          <ExternalLink />
          {openLabel}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * The view options popover: SOURCE,
 * SHOW (Jira only - Board columns / JQL filter), then the column checklist or
 * the JQL box with its presets and live validity line. Column ticks apply at
 * once; a query applies on Apply.
 */
function ViewOptions({
  open,
  onOpenChange,
  view,
  onChange,
  localCount,
  jiraLabel,
  jiraCount,
  columns,
  previewQuery,
  scope,
  projectLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: ChangesTasksView;
  onChange: (next: ChangesTasksView) => void;
  localCount: number;
  jiraLabel: string | null;
  jiraCount: number;
  columns: { id: string; name: string; kind: 'filter' | 'local'; color: string; count: number }[];
  previewQuery:
    ((jql: string) => Promise<{ tickets: JiraTicket[]; total: number } | { error: string }>) | null;
  scope: string | null;
  /** The project's folder name, beside the popover's title. */
  projectLabel: string | null;
}) {
  const ids = columns.map((c) => c.id);
  const shown = new Set(visibleColumnIds(view, ids));
  const jira = view.source === 'jira';
  const [draft, setDraft] = useState(view.jql);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (open) setDraft(view.jql);
  }, [open, view.jql]);
  // Live validity: the column dialog's preview call, debounced.
  useEffect(() => {
    if (!open || !jira || view.mode !== 'jql' || !previewQuery || !draft.trim()) {
      setCheck(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void previewQuery(draft).then((r) => {
        if (!alive) return;
        setCheck(
          'error' in r
            ? { ok: false, text: r.error }
            : {
                ok: true,
                text: `Valid query · ${r.total} matching ticket${r.total === 1 ? '' : 's'}`,
              },
        );
      });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [open, jira, view.mode, draft, previewQuery]);

  const heading = (text: string): ReactNode => (
    <DropdownMenuLabel className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] tracking-[1px] text-foreground-subtle">
      {text}
    </DropdownMenuLabel>
  );

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="View options"
          title="Which tasks show here"
          className={cn(
            'transition-colors hover:text-foreground',
            open ? 'text-primary' : 'text-foreground-muted',
          )}
        >
          <SlidersHorizontal className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <div className="flex items-center justify-between px-2 pb-1 pt-1.5">
          <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-foreground">
            Tasks in Changes
          </span>
          {projectLabel && (
            <span className="min-w-0 truncate pl-2 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              {projectLabel}
            </span>
          )}
        </div>
        {heading('SOURCE')}
        <DropdownMenuRadioGroup
          value={view.source}
          onValueChange={(v) => onChange({ ...view, source: v === 'jira' ? 'jira' : 'local' })}
        >
          <DropdownMenuRadioItem value="local" onSelect={(e) => e.preventDefault()}>
            <span className="min-w-0 flex-1">Local tasks</span>
            <span className="font-mono text-foreground-subtle">{localCount}</span>
          </DropdownMenuRadioItem>
          {jiraLabel && (
            <DropdownMenuRadioItem value="jira" onSelect={(e) => e.preventDefault()}>
              <span className="min-w-0 flex-1 truncate">{jiraLabel}</span>
              <span className="font-mono text-foreground-subtle">{jiraCount}</span>
            </DropdownMenuRadioItem>
          )}
        </DropdownMenuRadioGroup>
        {jira && (
          <>
            {heading('SHOW')}
            <DropdownMenuRadioGroup
              value={view.mode}
              onValueChange={(v) => onChange({ ...view, mode: v === 'jql' ? 'jql' : 'columns' })}
            >
              <DropdownMenuRadioItem value="columns" onSelect={(e) => e.preventDefault()}>
                Board columns
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="jql" onSelect={(e) => e.preventDefault()}>
                JQL filter
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </>
        )}
        {jira && view.mode === 'jql' ? (
          <div className="flex flex-col gap-2 px-2 pb-2 pt-1">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
                JQL
              </span>
              {scope && (
                <span className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-subtle">
                  project scope added automatically
                </span>
              )}
            </div>
            <textarea
              aria-label="JQL"
              value={draft}
              // The menu's typeahead would otherwise eat the keystrokes.
              onKeyDown={(e) => e.stopPropagation()}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              spellCheck={false}
              className={cn(
                'w-full resize-none rounded-md border bg-input px-2.5 py-2 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none',
                check && !check.ok
                  ? 'border-destructive'
                  : 'border-border focus:border-border-strong',
              )}
            />
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setDraft(p.jql)}
                  className="rounded-full border border-border px-2 py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted hover:text-foreground"
                >
                  {p.label}
                </button>
              ))}
            </div>
            {check && (
              <p
                role={check.ok ? 'status' : 'alert'}
                className={cn(
                  'flex items-start gap-1.5 text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug',
                  check.ok ? 'font-mono text-foreground-muted' : 'text-destructive',
                )}
              >
                {check.ok ? (
                  <CircleCheck className="mt-px size-3 shrink-0 text-success" />
                ) : (
                  <CircleX className="mt-px size-3 shrink-0" />
                )}
                {check.text}
              </p>
            )}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={!draft.trim() || (check != null && !check.ok)}
                onClick={() => {
                  onChange({ ...view, jql: draft.trim() });
                  onOpenChange(false);
                }}
                className="rounded-md bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:bg-muted disabled:text-foreground-subtle"
              >
                Apply
              </button>
            </div>
          </div>
        ) : (
          <>
            {heading('COLUMNS')}
            {columns.length === 0 && (
              <p className="px-2 pb-1.5 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                This board has no columns yet.
              </p>
            )}
            {columns.map((c) => (
              <DropdownMenuCheckboxItem
                key={c.id}
                checked={shown.has(c.id)}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={() => onChange(toggleColumn(view, ids, c.id))}
              >
                {c.kind === 'filter' ? (
                  <Funnel className="size-3 text-foreground-subtle" />
                ) : (
                  <span className="size-[7px] rounded-full" style={{ backgroundColor: c.color }} />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold uppercase">
                  {c.name}
                </span>
                <span className="font-mono text-foreground-subtle">{c.count}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </>
        )}
        <p className="px-2 pb-1.5 pt-1 text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
          Saved for this project - the board in Tasks stays as it is.
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
