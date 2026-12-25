import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { eq, useLiveQuery } from '@tanstack/react-db';
import { agentSessionsCollection } from '@renderer/lib/collections';
import {
  jiraBoardsCollection,
  jiraColumnsCollection,
  jiraConnectionsCollection,
  jiraPlacementsCollection,
  type JiraColumn,
  type JiraPlacement,
} from '../db/collections';
import {
  JiraContext,
  type JiraBoardColumn,
  type JiraColumnInput,
  type JiraContextValue,
  type JiraTicket,
  type JiraTransition,
} from './context';
import {
  blocksToText,
  ticketPrompt,
  bucketKeys,
  changedProbeJql,
  deriveCards,
  reconcileFeeds,
  reconcileTickets,
  ticketOf,
  transitionForColumn,
  type JiraFeeds,
} from './derive';
import { appendOrder, sortByOrder } from '../tasks/order';
import { getDefaultTaskAgent, plainCommand, taskLaunchLine } from '../tasks/settings';
import { launchSession } from '@renderer/lib/session/launch-session';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { JiraDetailsDialog } from './jira-details-dialog';
import { JiraColumnDialog } from './jira-column-dialog';

/** The default feed every new board starts with. */
const SEED_COLUMN = {
  name: 'My tasks',
  jql: 'assignee = currentUser() AND resolution = EMPTY ORDER BY updated DESC',
};

// Live-feel polling: while the board is open, a cheap delta probe every
// PROBE_MS decides whether the full feed re-fetch runs; a window re-focus
// refreshes immediately when the data is older than FOCUS_STALE_MS.
const PROBE_MS = 45_000;
const FOCUS_STALE_MS = 30_000;
// After a transition the app moves itself, the feed re-fetch retries on this
// backoff until Jira's search index reflects the move (see knownTickets).
const SETTLE_RETRY_MS = [1_500, 4_000, 10_000];

/**
 * Data provider for the Jira board inside the Tasks tool window: joins the
 * jira_* collections to the active project's board, fetches each filter
 * column's feed (plus one `key in (…)` fetch for bucketed tickets) through
 * window.api.jira, and exposes the board mutations - placements and columns
 * are local TanStack DB writes; status transitions go to Jira and re-sync.
 * Also hosts the ticket-details dialog so cards and menus can open it.
 */
export function JiraProvider({
  projectId,
  projectPath,
  open,
  onClose,
  children,
}: {
  projectId: string | null;
  projectPath: string | null;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const navigate = useNavigate();

  const { data: connections } = useLiveQuery((q) =>
    q
      .from({ connection: jiraConnectionsCollection })
      .where(({ connection }) => eq(connection.ownerId, LOCAL_OWNER)),
  );
  const { data: allBoards } = useLiveQuery((q) =>
    q.from({ board: jiraBoardsCollection }).where(({ board }) => eq(board.ownerId, LOCAL_OWNER)),
  );
  const { data: allColumns, isReady: columnsReady } = useLiveQuery((q) =>
    q
      .from({ column: jiraColumnsCollection })
      .where(({ column }) => eq(column.ownerId, LOCAL_OWNER)),
  );
  const { data: allPlacements } = useLiveQuery((q) =>
    q
      .from({ placement: jiraPlacementsCollection })
      .where(({ placement }) => eq(placement.ownerId, LOCAL_OWNER)),
  );
  const { data: allSessions } = useLiveQuery((q) =>
    q
      .from({ session: agentSessionsCollection })
      .where(({ session }) => eq(session.ownerId, LOCAL_OWNER)),
  );

  const board = useMemo(
    () => allBoards.find((b) => b.projectId === projectId) ?? null,
    [allBoards, projectId],
  );
  const connection = useMemo(
    () => (board ? (connections.find((c) => c.id === board.connectionId) ?? null) : null),
    [connections, board],
  );
  const auth = useMemo(
    () =>
      board && connection
        ? { connectionId: connection.id, site: connection.site, email: connection.email }
        : null,
    [board, connection],
  );
  const columns = useMemo(
    () => sortByOrder(allColumns.filter((c) => c.boardId === board?.id)),
    [allColumns, board?.id],
  );
  const placements = useMemo(
    () => allPlacements.filter((p) => p.boardId === board?.id),
    [allPlacements, board?.id],
  );
  const sessionsById = useMemo(
    () => new Map(allSessions.map((s) => [s.id, s] as const)),
    [allSessions],
  );

  // A mapped board with no columns yet gets the seeded MY TASKS feed. Ref
  // guards StrictMode's double effect, same as the tasks board seed. The
  // isReady gate is load-bearing: on launch the query is EMPTY until the
  // initial sync lands, and seeding against that empty snapshot duplicated
  // the column on every app start with the board open.
  const seededBoards = useRef(new Set<string>());
  useEffect(() => {
    if (!open || !board || !columnsReady) return;
    if (allColumns.some((c) => c.boardId === board.id)) return;
    if (seededBoards.current.has(board.id)) return;
    seededBoards.current.add(board.id);
    const now = new Date();
    jiraColumnsCollection.insert({
      id: crypto.randomUUID(),
      boardId: board.id,
      kind: 'filter',
      name: SEED_COLUMN.name,
      jql: SEED_COLUMN.jql,
      color: '#a1a1aa',
      sortOrder: 1,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
  }, [open, board, columnsReady, allColumns]);

  // Whether THIS machine holds a readable token for the board's connection -
  // imported connections (settings transfer) surface here as "reconnect".
  const [tokenOk, setTokenOk] = useState<boolean | null>(null);
  useEffect(() => {
    const id = connection?.id;
    if (!id || !window.api?.jira) {
      setTokenOk(null);
      return;
    }
    let cancelled = false;
    void window.api.jira.tokenStates([id]).then((res) => {
      if (cancelled) return;
      // No answer is not "no token": unknown.
      setTokenOk(res.states ? res.states[id] === true : null);
    });
    return () => {
      cancelled = true;
    };
  }, [connection?.id, connections]);

  // The Jira board's column→statuses mapping (Agile API). Refetched with the
  // manual refresh; [] (no software board / fetch failed) falls the move menu
  // back to raw transitions.
  const [boardColumns, setBoardColumns] = useState<JiraBoardColumn[]>([]);

  // --- Feed fetching ---------------------------------------------------------

  const [feeds, setFeeds] = useState<JiraFeeds>(new Map());
  const [bucketTickets, setBucketTickets] = useState<JiraTicket[]>([]);
  const [loading, setLoading] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<Date | null>(null);
  const lastSyncRef = useRef<Date | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const refresh = useCallback(() => setRefreshTick((t) => t + 1), []);

  // Tickets the app just moved, by key. Jira's search index is eventually
  // consistent, so for a few seconds the feeds echo the OLD status; these
  // consistent copies (the /issue read right after the transition POST)
  // overlay whatever a fetch returns for them, and the fetch retries on
  // SETTLE_RETRY_MS until the index agrees - before, a moved card sat on its
  // old status until the next probe.
  const knownTickets = useRef(new Map<string, JiraTicket>());

  useEffect(() => {
    if (!auth || !board || tokenOk !== true || !window.api?.jira) {
      setBoardColumns([]);
      return;
    }
    let cancelled = false;
    void window.api.jira.boardColumns(auth, board.projectKey).then((res) => {
      if (!cancelled) setBoardColumns(res.columns ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [auth, board, tokenOk, refreshTick]);

  // Re-fetch when the queries themselves change, not on unrelated column edits.
  const feedSignature = useMemo(
    () =>
      JSON.stringify([
        columns.filter((c) => c.kind === 'filter').map((c) => [c.id, c.jql]),
        bucketKeys(placements).sort(),
      ]),
    [columns, placements],
  );

  useEffect(() => {
    if (!open || !auth || !board || tokenOk !== true || !window.api?.jira) return;
    const filterColumns = columns.filter((c) => c.kind === 'filter');
    const keys = bucketKeys(placements);
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // `attempt` > 0 is a settle retry (knownTickets): quiet - no spinner.
    const run = async (attempt = 0): Promise<void> => {
      if (attempt === 0) setLoading(true);
      const nextFeeds: JiraFeeds = new Map();
      let firstError: string | null = null;
      // Null = the bucket fetch failed; the previous bucket tickets stay.
      const [nextBuckets] = await Promise.all([
        (async (): Promise<JiraTicket[] | null> => {
          if (keys.length === 0) return [];
          const res = await window.api.jira.search(auth, {
            jql: `key in (${keys.join(', ')})`,
          });
          return res.result ? res.result.tickets : null;
        })(),
        ...filterColumns.map(async (column) => {
          const res = await window.api.jira.search(auth, {
            jql: column.jql,
            projectKey: board.projectKey,
            withCount: true,
          });
          if (res.result) nextFeeds.set(column.id, res.result);
          else firstError ??= res.error ?? 'Sync failed';
        }),
      ]);
      if (cancelled) return;
      // Settle what the app knows better than the index; a known ticket the
      // fetch agrees on (or no longer lists) is done with.
      const known = knownTickets.current;
      const settledFeeds = reconcileFeeds(nextFeeds, known);
      const settledBuckets = nextBuckets ? reconcileTickets(nextBuckets, known) : null;
      const stale = new Set([...settledFeeds.stale, ...(settledBuckets?.stale ?? [])]);
      for (const key of [...known.keys()]) if (!stale.has(key)) known.delete(key);
      setFeeds(settledFeeds.feeds);
      if (settledBuckets) setBucketTickets(settledBuckets.tickets);
      setSyncError(firstError);
      const syncedAt = new Date();
      lastSyncRef.current = syncedAt;
      setLastSyncAt(syncedAt);
      setLoading(false);
      transitionsCache.current.clear();
      if (stale.size === 0) return;
      const delay = SETTLE_RETRY_MS[attempt];
      // Out of retries: the overlay stays until the next fetch, which is
      // Jira's word from here on.
      if (delay === undefined) known.clear();
      else retryTimer = setTimeout(() => void run(attempt + 1), delay);
    };
    void run();
    // Delta probe: one approximate-count request; a change (or a probe error,
    // fail-open) triggers the real re-fetch. Relative date math sidesteps
    // timezone questions; +1 minute over-covers the boundary.
    const probe = async (): Promise<void> => {
      const last = lastSyncRef.current;
      if (!last) {
        await run();
        return;
      }
      const res = await window.api.jira.changedCount(
        auth,
        changedProbeJql(board.projectKey, last.getTime(), Date.now()),
      );
      if (cancelled) return;
      if (res.count === undefined || res.count > 0) await run();
    };
    const timer = setInterval(() => void probe(), PROBE_MS);
    // Coming back to the app is the moment staleness is noticed - refresh
    // right away when the last sync isn't fresh.
    const onFocus = (): void => {
      const last = lastSyncRef.current;
      if (!cancelled && (!last || Date.now() - last.getTime() > FOCUS_STALE_MS)) void probe();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(retryTimer);
      window.removeEventListener('focus', onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- feedSignature stands in for columns/placements
  }, [open, auth, board?.id, tokenOk, feedSignature, refreshTick]);

  const derived = useMemo(
    () => deriveCards({ columns, placements, feeds, bucketTickets }),
    [columns, placements, feeds, bucketTickets],
  );
  const totalsByColumn = useMemo(() => {
    const totals = new Map<string, number>();
    for (const column of columns) {
      if (column.kind === 'filter') totals.set(column.id, feeds.get(column.id)?.total ?? 0);
      else totals.set(column.id, derived.cardsByColumn.get(column.id)?.length ?? 0);
    }
    return totals;
  }, [columns, feeds, derived.cardsByColumn]);

  // --- Placements ------------------------------------------------------------

  const upsertPlacement = useCallback(
    (key: string, patch: Partial<Pick<JiraPlacement, 'columnId' | 'sessionId' | 'sortOrder'>>) => {
      if (!board) return;
      const existing = placements.find((p) => p.ticketKey === key);
      if (existing) {
        jiraPlacementsCollection.update(existing.id, (draft) => {
          if (patch.columnId !== undefined) draft.columnId = patch.columnId;
          if (patch.sessionId !== undefined) draft.sessionId = patch.sessionId;
          if (patch.sortOrder !== undefined) draft.sortOrder = patch.sortOrder;
        });
        return;
      }
      const now = new Date();
      jiraPlacementsCollection.insert({
        id: crypto.randomUUID(),
        boardId: board.id,
        columnId: patch.columnId ?? null,
        ticketKey: key,
        sessionId: patch.sessionId ?? null,
        sortOrder: patch.sortOrder ?? 0,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
    },
    [board, placements],
  );

  const moveTicket = useCallback<JiraContextValue['moveTicket']>(
    (key, columnId, sortOrder) => {
      const existing = placements.find((p) => p.ticketKey === key);
      if (columnId == null) {
        if (!existing) return;
        // A row that carries nothing else disappears; a session link survives.
        if (existing.sessionId == null) jiraPlacementsCollection.delete(existing.id);
        else jiraPlacementsCollection.update(existing.id, (draft) => (draft.columnId = null));
        return;
      }
      const order =
        sortOrder ?? appendOrder(sortByOrder(placements.filter((p) => p.columnId === columnId)));
      upsertPlacement(key, { columnId, sortOrder: order });
    },
    [placements, upsertPlacement],
  );

  // --- Columns ---------------------------------------------------------------

  const addColumn = useCallback<JiraContextValue['addColumn']>(
    (input: JiraColumnInput) => {
      if (!board) return;
      const now = new Date();
      jiraColumnsCollection.insert({
        id: crypto.randomUUID(),
        boardId: board.id,
        kind: input.kind,
        name: input.name,
        jql: input.kind === 'filter' ? input.jql : '',
        color: input.kind === 'local' ? input.color : '#a1a1aa',
        sortOrder: appendOrder(columns),
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
    },
    [board, columns],
  );

  const updateColumn = useCallback<JiraContextValue['updateColumn']>((id, patch) => {
    jiraColumnsCollection.update(id, (draft) => {
      if (patch.name !== undefined) draft.name = patch.name;
      if (patch.jql !== undefined) draft.jql = patch.jql;
      if (patch.color !== undefined) draft.color = patch.color;
    });
  }, []);

  const deleteColumn = useCallback<JiraContextValue['deleteColumn']>(
    async (id) => {
      const column = columns.find((c) => c.id === id);
      if (!column) return;
      const claimed = placements.filter((p) => p.columnId === id).length;
      const ok = await confirmDialog({
        title: `Delete “${column.name}”?`,
        description:
          column.kind === 'local'
            ? claimed > 0
              ? `Its ${String(claimed)} tickets go back to their feeds - Jira is untouched.`
              : 'Jira is untouched.'
            : 'The saved query is removed - Jira is untouched.',
        confirmLabel: 'Delete column',
        destructive: true,
      });
      if (!ok) return;
      // The DB set-nulls placements and main re-broadcasts them (db/ipc.ts).
      jiraColumnsCollection.delete(id);
    },
    [columns, placements],
  );

  const reorderColumn = useCallback<JiraContextValue['reorderColumn']>((id, sortOrder) => {
    jiraColumnsCollection.update(id, (draft) => {
      draft.sortOrder = sortOrder;
    });
  }, []);

  const previewQuery = useCallback<JiraContextValue['previewQuery']>(
    async (jql) => {
      if (!auth || !board) return { error: 'No Jira board for this project yet.' };
      if (!window.api?.jira) return { error: 'Desktop app only.' };
      const res = await window.api.jira.search(auth, {
        jql,
        projectKey: board.projectKey,
        withCount: true,
      });
      if (!res.result) return { error: res.error ?? 'Query failed' };
      return res.result;
    },
    [auth, board],
  );

  // --- Tickets ---------------------------------------------------------------

  const transitionsCache = useRef(new Map<string, Promise<JiraTransition[]>>());
  const transitionsFor = useCallback<JiraContextValue['transitionsFor']>(
    (key) => {
      if (!auth || !window.api?.jira) return Promise.resolve([]);
      const cached = transitionsCache.current.get(key);
      if (cached) return cached;
      const promise = window.api.jira
        .transitions(auth, key)
        .then((res) => res.transitions ?? [])
        .catch(() => []);
      transitionsCache.current.set(key, promise);
      return promise;
    },
    [auth],
  );

  const applyTransition = useCallback<JiraContextValue['applyTransition']>(
    async (key, transitionId) => {
      if (!auth || !window.api?.jira) return { error: 'Desktop app only.' };
      const res = await window.api.jira.transition(auth, key, transitionId);
      if (!res.ok) return { error: res.error ?? 'Transition failed' };
      transitionsCache.current.delete(key);
      // Read the ticket back: /issue serves the live record, unlike search.
      // The copy overlays the board right away; the re-fetch below then keeps
      // asking until the search index agrees (the settle loop in run).
      const fresh = await window.api.jira.issue(auth, key);
      const ticket = fresh.issue ? ticketOf(fresh.issue) : null;
      if (ticket) {
        knownTickets.current.set(key, ticket);
        const known = new Map([[key, ticket]]);
        setFeeds((prev) => reconcileFeeds(prev, known).feeds);
        setBucketTickets((prev) => reconcileTickets(prev, known).tickets);
      }
      refresh();
      return { ticket };
    },
    [auth, refresh],
  );

  const issueDetail = useCallback<JiraContextValue['issueDetail']>(
    async (key) => {
      if (!auth || !window.api?.jira) return { error: 'Desktop app only.' };
      const res = await window.api.jira.issue(auth, key);
      return res.issue ?? { error: res.error ?? 'Could not load the ticket' };
    },
    [auth],
  );

  const openInJira = useCallback<JiraContextValue['openInJira']>(
    (key) => {
      if (connection) window.open(`https://${connection.site}/browse/${key}`);
    },
    [connection],
  );

  const moveToJiraColumn = useCallback<JiraContextValue['moveToJiraColumn']>(
    async (key, column) => {
      const transitions = await transitionsFor(key);
      const pick = transitionForColumn(transitions, column);
      if (!pick) {
        setSyncError(`No workflow move reaches “${column.name}” for ${key}.`);
        return;
      }
      if (pick.hasScreen) {
        // The move needs a Jira screen (required fields) - finish it there.
        openInJira(key);
        return;
      }
      const res = await applyTransition(key, pick.id);
      if (res.error !== undefined) setSyncError(res.error);
    },
    [transitionsFor, applyTransition, openInJira],
  );

  const startTicketSession = useCallback<JiraContextValue['startTicketSession']>(
    async (ticket, opts) => {
      if (!connection) return;
      const agent = getDefaultTaskAgent();
      const sessionId = await launchSession({
        name: `${ticket.key} ${ticket.summary}`,
        startCommand: plainCommand(agent.command),
        // Resolved when the terminal spawns: the prompt carries the ticket's
        // full description (headings/lists flattened to markdown-ish text, no
        // comments) - fetched best-effort so an offline start still works.
        firstRunCommand: async () => {
          let description = '';
          const detail = await issueDetail(ticket.key);
          if (!('error' in detail)) description = blocksToText(detail.descriptionBlocks);
          const prompt = ticketPrompt({
            key: ticket.key,
            summary: ticket.summary,
            description,
            site: connection.site,
            extra: opts?.extraPrompt,
          });
          return taskLaunchLine(agent.command, prompt);
        },
        agentLabel: agent.name,
        runOnNewTerminal: true,
        projectId,
        projectPath,
        ownerId: LOCAL_OWNER,
        worktree: opts?.worktree ?? false,
        branch: opts?.branch ?? false,
        // No setup command of its own: the project's worktree setup applies
        // (Settings → Worktrees), copy list included.
      });
      if (!sessionId) return;
      upsertPlacement(ticket.key, { sessionId });
    },
    [connection, projectId, projectPath, upsertPlacement, issueDetail],
  );

  const openTicketSession = useCallback<JiraContextValue['openTicketSession']>(
    (key) => {
      const sessionId = derived.placementByKey.get(key)?.sessionId;
      if (!sessionId) return;
      onClose();
      void navigate({ to: '/sessions/$sessionId', params: { sessionId } });
    },
    [derived.placementByKey, onClose, navigate],
  );

  const [dialogTicket, setDialogTicket] = useState<JiraTicket | null>(null);
  const openTicket = useCallback((ticket: JiraTicket) => setDialogTicket(ticket), []);

  // Hosted here (like the details dialog) so the board toolbar, column
  // headers AND card menus can all open it.
  const [columnEditor, setColumnEditor] = useState<{
    column: JiraColumn | null;
    kind: 'filter' | 'local';
  } | null>(null);
  const openColumnEditor = useCallback<JiraContextValue['openColumnEditor']>(
    (column, initialKind) =>
      setColumnEditor({ column, kind: column?.kind ?? initialKind ?? 'filter' }),
    [],
  );

  const value = useMemo<JiraContextValue>(
    () => ({
      connections,
      board,
      connection,
      tokenOk,
      auth,
      columns,
      cardsByColumn: derived.cardsByColumn,
      totalsByColumn,
      placementByKey: derived.placementByKey,
      sessionsById,
      loading,
      syncError,
      lastSyncAt,
      refresh,
      moveTicket,
      openTicket,
      addColumn,
      updateColumn,
      deleteColumn,
      reorderColumn,
      openColumnEditor,
      previewQuery,
      boardColumns,
      moveToJiraColumn,
      transitionsFor,
      applyTransition,
      issueDetail,
      startTicketSession,
      openTicketSession,
      openInJira,
      projectPath,
    }),
    [
      connections,
      board,
      connection,
      tokenOk,
      auth,
      columns,
      derived.cardsByColumn,
      totalsByColumn,
      derived.placementByKey,
      sessionsById,
      loading,
      syncError,
      lastSyncAt,
      refresh,
      moveTicket,
      openTicket,
      addColumn,
      updateColumn,
      deleteColumn,
      reorderColumn,
      openColumnEditor,
      previewQuery,
      boardColumns,
      moveToJiraColumn,
      transitionsFor,
      applyTransition,
      issueDetail,
      startTicketSession,
      openTicketSession,
      openInJira,
      projectPath,
    ],
  );

  return (
    <JiraContext.Provider value={value}>
      {children}
      <JiraDetailsDialog ticket={dialogTicket} onClose={() => setDialogTicket(null)} />
      <JiraColumnDialog
        open={columnEditor != null}
        column={columnEditor?.column ?? null}
        initialKind={columnEditor?.kind ?? 'filter'}
        onClose={() => setColumnEditor(null)}
      />
    </JiraContext.Provider>
  );
}
