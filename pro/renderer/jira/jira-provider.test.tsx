import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JiraProvider } from './jira-provider';
import { useJira, type JiraTicket } from './context';
import { fakeDb, stubApi } from '@renderer/test-support';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

/**
 * The MY TASKS seed must wait for the columns query's initial sync: on app
 * launch with the board open, the collection is EMPTY for a beat before the
 * DB rows land, and seeding against that empty snapshot duplicated the
 * column on every start (the two-MY-TASKS bug). Collections are module
 * singletons, so both tests share one fakeDb and use distinct boards.
 */

const OWNER = '00000000-0000-4000-8000-000000000000';
const NOW = new Date('2026-08-22T10:00:00.000Z');
const CONNECTION = '00000000-0000-4000-8000-00000000c001';
const PROJECT_A = '00000000-0000-4000-8000-0000000000aa';
const BOARD_A = '00000000-0000-4000-8000-00000000b0aa';
const PROJECT_B = '00000000-0000-4000-8000-0000000000bb';
const BOARD_B = '00000000-0000-4000-8000-00000000b0bb';
const PROJECT_PATH = '/Users/emmaw/code/production-pipeline';
const COLUMN_A = '00000000-0000-4000-8000-00000000f001';
// A third board, pre-seeded with two columns, for the reorder test.
const PROJECT_C = '00000000-0000-4000-8000-0000000000cc';
const BOARD_C = '00000000-0000-4000-8000-00000000b0cc';
const COLUMN_C1 = '00000000-0000-4000-8000-00000000f0c1';
const COLUMN_C2 = '00000000-0000-4000-8000-00000000f0c2';

const TICKET: JiraTicket = {
  key: 'PROD-142',
  summary: 'Rate-limit the webhook endpoint',
  status: 'In Progress',
  statusId: '3',
  statusCategory: 'indeterminate',
  issueType: 'Task',
  priority: 'High',
  assignee: { accountId: 'user-1', displayName: 'Emma Wilson' },
  reporter: { accountId: 'user-2', displayName: 'James Carter' },
  storyPoints: 5,
  sprint: 'PROD Sprint 24',
  components: ['payments'],
  updated: null,
};

/** A ticket whose `KEY summary` overflows the 64-character session label. */
const LONG_TICKET: JiraTicket = {
  ...TICKET,
  key: 'PROD-1234',
  summary: 'Rate limit the webhook endpoint so that clients cannot overload the ingestion service',
};

const db = fakeDb();

const row = (extra: Record<string, unknown>): Record<string, unknown> & { id: string } => ({
  ownerId: OWNER,
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
  id: String(extra.id),
});

// Pre-seed the world BEFORE the collections' first sync: one connection, two
// mapped boards, and board A already carrying its MY TASKS column - the state
// a relaunch starts from.
db.tables.set(
  'jira_connections',
  new Map([
    [CONNECTION, row({ id: CONNECTION, site: 'acme.atlassian.net', email: 'emmaw@example.com' })],
  ]),
);
db.tables.set(
  'jira_boards',
  new Map([
    [
      BOARD_A,
      row({ id: BOARD_A, projectId: PROJECT_A, connectionId: CONNECTION, projectKey: 'PROD' }),
    ],
    [
      BOARD_B,
      row({ id: BOARD_B, projectId: PROJECT_B, connectionId: CONNECTION, projectKey: 'MOB' }),
    ],
    [
      BOARD_C,
      row({ id: BOARD_C, projectId: PROJECT_C, connectionId: CONNECTION, projectKey: 'PAY' }),
    ],
  ]),
);
db.tables.set(
  'jira_columns',
  new Map([
    [
      COLUMN_A,
      row({
        id: COLUMN_A,
        boardId: BOARD_A,
        kind: 'filter',
        name: 'My tasks',
        jql: 'assignee = currentUser()',
        color: '#a1a1aa',
        sortOrder: 1,
      }),
    ],
    [
      COLUMN_C1,
      row({
        id: COLUMN_C1,
        boardId: BOARD_C,
        kind: 'filter',
        name: 'Backlog',
        jql: 'status = "To Do"',
        color: '#a1a1aa',
        sortOrder: 1,
      }),
    ],
    [
      COLUMN_C2,
      row({
        id: COLUMN_C2,
        boardId: BOARD_C,
        kind: 'local',
        name: 'In review',
        jql: '',
        color: '#60a5fa',
        sortOrder: 2,
      }),
    ],
  ]),
);

/** Local branches the repo already has - what a launch's branch must avoid. */
const existingBranches: string[] = [];

const api = stubApi({
  db: db.api,
  git: {
    repoRoot: vi.fn(async () => ({ root: PROJECT_PATH })),
    refs: vi.fn(async () => ({
      refs: {
        repo: true,
        branches: existingBranches.map((name) => ({
          name,
          current: false,
          upstream: null,
          ahead: 0,
          behind: 0,
          gone: false,
        })),
        remotes: [],
        worktrees: [],
        stashes: [],
        tags: [],
        fetchedAt: null,
      },
    })),
    worktreeAdd: vi.fn(async () => ({ ok: true })),
  },
  terminal: {
    create: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    onActivity: vi.fn(() => () => {}),
    onActivityExit: vi.fn(() => () => {}),
  },
  jira: {
    tokenStates: vi.fn(
      async (): Promise<{ states?: Record<string, boolean>; error?: string; code?: string }> => ({
        states: { [CONNECTION]: true },
      }),
    ),
    search: vi.fn(async () => ({ result: { tickets: [] as JiraTicket[], total: 0 } })),
    projects: vi.fn(async () => ({ projects: [] })),
    transitions: vi.fn(async () => ({ transitions: [] })),
    boardColumns: vi.fn(async () => ({ columns: [] })),
    changedCount: vi.fn(async (): Promise<{ count?: number; error?: string; code?: string }> => ({
      count: 0,
    })),
    transition: vi.fn(async () => ({ ok: true as const })),
    issue: vi.fn(issueOf(TICKET)),
  },
});

function issueOf(ticket: JiraTicket) {
  return async () => ({
    issue: {
      ...ticket,
      descriptionBlocks: [
        {
          type: 'paragraph' as const,
          runs: [{ text: 'Cap the endpoint at 100 requests a minute.' }],
        },
      ],
      comments: [],
      commentCount: 0,
    },
  });
}

const columnsOf = (boardId: string): unknown[] =>
  [...(db.tables.get('jira_columns')?.values() ?? [])].filter(
    (c) => (c as { boardId?: string }).boardId === boardId,
  );

describe('the MY TASKS seed', () => {
  it('does not re-seed a board whose column already exists in the DB', async () => {
    render(
      <JiraProvider projectId={PROJECT_A} projectPath={null} open onClose={() => {}}>
        <div />
      </JiraProvider>,
    );
    // Let the initial sync land and every effect settle; the pre-existing
    // column must be the only one - a second insert here IS the launch bug.
    await waitFor(() => expect(columnsOf(BOARD_A)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(columnsOf(BOARD_A)).toHaveLength(1);
  });

  it('seeds exactly one MY TASKS column for a freshly mapped board', async () => {
    render(
      <JiraProvider projectId={PROJECT_B} projectPath={null} open onClose={() => {}}>
        <div />
      </JiraProvider>,
    );
    await waitFor(() => expect(columnsOf(BOARD_B)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(columnsOf(BOARD_B)).toHaveLength(1);
    expect((columnsOf(BOARD_B)[0] as { name: string }).name).toBe('My tasks');
  });
});

/** What a column drag commits: the dropped column's new sortOrder. */
function ReorderHarness(): React.ReactElement {
  const { columns, reorderColumn } = useJira();
  return (
    <>
      <span>order: {columns.map((c) => c.name).join(', ')}</span>
      {/* The midpoint arithmetic behind the dropped value is covered by
          lib/tasks/order.test.ts; here 0.5 is "before the first column". */}
      <button type="button" onClick={() => reorderColumn(COLUMN_C2, 0.5)}>
        drag review to the front
      </button>
    </>
  );
}

describe('reordering the board columns', () => {
  it('persists the dropped column\u2019s sortOrder and re-reads the board in that order', async () => {
    const user = userEvent.setup();
    render(
      <JiraProvider projectId={PROJECT_C} projectPath={null} open onClose={() => {}}>
        <ReorderHarness />
      </JiraProvider>,
    );
    await screen.findByText('order: Backlog, In review');

    await user.click(screen.getByRole('button', { name: 'drag review to the front' }));

    await screen.findByText('order: In review, Backlog');
    const moved = columnsOf(BOARD_C).find((c) => (c as { id: string }).id === COLUMN_C2) as {
      sortOrder: number;
    };
    expect(moved.sortOrder).toBe(0.5);
  });
});

/** A card's "Create session" - the provider's launch, reached through the context. */
function LaunchHarness(): React.ReactElement {
  const { startTicketSession, connection, placementByKey } = useJira();
  return (
    <>
      <span>{connection ? `connected ${connection.site}` : 'no connection'}</span>
      <span>{placementByKey.get(TICKET.key)?.sessionId ? 'linked' : 'unlinked'}</span>
      <span>
        {placementByKey.get(LONG_TICKET.key)?.sessionId ? 'long linked' : 'long unlinked'}
      </span>
      <button type="button" onClick={() => void startTicketSession(TICKET, { worktree: true })}>
        create session
      </button>
      <button type="button" onClick={() => void startTicketSession(TICKET, { worktree: false })}>
        create session without worktree
      </button>
      <button
        type="button"
        onClick={() => void startTicketSession(LONG_TICKET, { worktree: false })}
      >
        create session for the long ticket
      </button>
    </>
  );
}

const sessionRows = (): { label: string; worktreePath: string | null }[] =>
  [...(db.tables.get('agent_sessions')?.values() ?? [])] as unknown as {
    label: string;
    worktreePath: string | null;
  }[];

async function createSessionFromTicket(
  button = 'create session',
  linked = 'linked',
): Promise<void> {
  const user = userEvent.setup();
  render(
    <JiraProvider projectId={PROJECT_A} projectPath={PROJECT_PATH} open onClose={() => {}}>
      <LaunchHarness />
    </JiraProvider>,
  );
  await screen.findByText('connected acme.atlassian.net');
  await user.click(screen.getByRole('button', { name: button }));
  await screen.findByText(linked);
}

describe('creating a session from a ticket', () => {
  beforeEach(() => {
    existingBranches.length = 0;
    api.git.worktreeAdd.mockClear();
    api.terminal.create.mockClear();
  });

  it('cuts a worktree named after the ticket and spawns the agent with the ticket as prompt', async () => {
    await createSessionFromTicket();

    expect(api.git.worktreeAdd).toHaveBeenCalledWith(
      PROJECT_PATH,
      `${PROJECT_PATH}/.worktree/prod-142-rate-limit-the-webhook-endpoint`,
      'prod-142-rate-limit-the-webhook-endpoint',
    );
    const [spawn] = api.terminal.create.mock.calls[0] as [
      { cwd: string | null; initialCommand?: string },
    ];
    expect(spawn.cwd).toBe(`${PROJECT_PATH}/.worktree/prod-142-rate-limit-the-webhook-endpoint`);
    // Key + summary, the description, and a link back - single-quoted for the shell.
    expect(spawn.initialCommand).toBe(
      "claude 'PROD-142 - Rate-limit the webhook endpoint\n\nCap the endpoint at 100 requests a minute.\n\nJira: https://acme.atlassian.net/browse/PROD-142'",
    );
  });

  it('runs the session in the project folder when the worktree tick is off', async () => {
    await createSessionFromTicket('create session without worktree');

    expect(api.git.worktreeAdd).not.toHaveBeenCalled();
    const [spawn] = api.terminal.create.mock.calls[0] as [{ cwd: string | null }];
    expect(spawn.cwd).toBe(PROJECT_PATH);
  });

  it('creates the session for a ticket whose summary overflows the label column', async () => {
    // `KEY summary` is as long as the ticket's author made it; the label column
    // holds 64 characters. Unclamped, the insert threw and the launch died
    // silently - the details dialog closed and nothing was created.
    await createSessionFromTicket('create session for the long ticket', 'long linked');

    const [session] = sessionRows().filter((s) => s.label.startsWith('PROD-1234'));
    expect(session.label).toBe('PROD-1234 Rate limit the webhook endpoint so that clients cannot');
    expect(session.worktreePath).toBeNull();
    expect(api.terminal.create).toHaveBeenCalledTimes(1);
  });

  it('gives a second session for the same ticket its own branch instead of failing', async () => {
    // The details footer and the card menu keep offering "Create session" once
    // a session exists - the second launch
    // wanted the first one's branch, which git refuses, so nothing was created.
    existingBranches.push('prod-142-rate-limit-the-webhook-endpoint');

    await createSessionFromTicket();

    expect(api.git.worktreeAdd).toHaveBeenCalledWith(
      PROJECT_PATH,
      `${PROJECT_PATH}/.worktree/prod-142-rate-limit-the-webhook-endpoint-2`,
      'prod-142-rate-limit-the-webhook-endpoint-2',
    );
    expect(api.terminal.create).toHaveBeenCalledTimes(1);
  });
});

/** The MY TASKS column as the board renders it, plus a card menu's move. */
function MoveHarness(): React.ReactElement {
  const { cardsByColumn, applyTransition, connection } = useJira();
  return (
    <>
      <span>{connection ? `connected ${connection.site}` : 'no connection'}</span>
      <ul>
        {(cardsByColumn.get(COLUMN_A) ?? []).map((card) => (
          <li key={card.ticket.key}>{`${card.ticket.key} ${card.ticket.status}`}</li>
        ))}
      </ul>
      <button type="button" onClick={() => void applyTransition(TICKET.key, '31')}>
        move to done
      </button>
    </>
  );
}

describe('moving a ticket in Jira', () => {
  const DONE: JiraTicket = {
    ...TICKET,
    status: 'Done',
    statusId: '5',
    statusCategory: 'done',
    updated: '2026-08-22T10:05:00.000+0000',
  };
  /** What Jira's search index currently says about the ticket. */
  let indexed: JiraTicket = TICKET;

  beforeEach(() => {
    indexed = TICKET;
    api.jira.search.mockImplementation(async () => ({ result: { tickets: [indexed], total: 1 } }));
    api.jira.transition.mockClear();
    api.jira.issue.mockImplementation(issueOf(DONE));
  });
  afterEach(() => {
    vi.useRealTimers();
    api.jira.search.mockImplementation(async () => ({ result: { tickets: [], total: 0 } }));
    api.jira.issue.mockImplementation(issueOf(TICKET));
  });

  it('shows the move at once and keeps re-fetching until the search index agrees', async () => {
    // Jira's search is eventually consistent: for seconds after a transition
    // the feed still returns the OLD status, so the refresh that followed a
    // move showed nothing - the card sat on its old status until the next
    // probe. The consistent /issue read-back must land on the card right
    // away, survive the stale re-fetch, and the board must keep asking.
    render(
      <JiraProvider projectId={PROJECT_A} projectPath={null} open onClose={() => {}}>
        <MoveHarness />
      </JiraProvider>,
    );
    await screen.findByText('PROD-142 In Progress');
    await new Promise((resolve) => setTimeout(resolve, 25));
    const searchesBefore = api.jira.search.mock.calls.length;
    vi.useFakeTimers({ shouldAdvanceTime: true });

    fireEvent.click(screen.getByRole('button', { name: 'move to done' }));

    await screen.findByText('PROD-142 Done');
    expect(api.jira.transition).toHaveBeenCalledWith(expect.anything(), 'PROD-142', '31');
    // The immediate re-fetch still says In Progress - it must not undo the move.
    await waitFor(() => expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 1));
    expect(screen.getByText('PROD-142 Done')).toBeTruthy();

    // The index catches up; the first settle retry picks it up …
    indexed = DONE;
    await vi.advanceTimersByTimeAsync(1_500);
    await waitFor(() => expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 2));
    expect(screen.getByText('PROD-142 Done')).toBeTruthy();

    // … and that settles it: no further retries.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 2);
  });

  it('gives up overlaying after the backoff runs out', async () => {
    // A move the index never reflects (someone moved it back in Jira, say)
    // must not keep the board polling forever: three retries, then Jira's
    // word stands at the next fetch.
    render(
      <JiraProvider projectId={PROJECT_A} projectPath={null} open onClose={() => {}}>
        <MoveHarness />
      </JiraProvider>,
    );
    await screen.findByText('PROD-142 In Progress');
    await new Promise((resolve) => setTimeout(resolve, 25));
    const searchesBefore = api.jira.search.mock.calls.length;
    vi.useFakeTimers({ shouldAdvanceTime: true });

    fireEvent.click(screen.getByRole('button', { name: 'move to done' }));
    await screen.findByText('PROD-142 Done');
    await waitFor(() => expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 1));
    for (const delay of [1_500, 4_000, 10_000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    await waitFor(() => expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 4));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(api.jira.search.mock.calls.length).toBe(searchesBefore + 4);
  });
});
