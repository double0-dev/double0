import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { JiraBoardView } from './jira-board';
import { JiraContext, type JiraCard, type JiraContextValue, type JiraTicket } from './context';
import type { JiraBoard, JiraColumn, JiraConnection } from '../db/collections';

const OWNER = '00000000-0000-4000-8000-000000000000';
const NOW = new Date('2026-09-21T10:00:00.000Z');
const CONNECTION_ID = '00000000-0000-4000-8000-00000000c001';
const BOARD_ID = '00000000-0000-4000-8000-00000000b001';

const CONNECTION: JiraConnection = {
  id: CONNECTION_ID,
  site: 'acme.atlassian.net',
  email: 'emmaw@example.com',
  accountId: 'user-1',
  displayName: 'Emma Wilson',
  ownerId: OWNER,
  createdAt: NOW,
  updatedAt: NOW,
};

const BOARD: JiraBoard = {
  id: BOARD_ID,
  projectId: '00000000-0000-4000-8000-0000000000aa',
  connectionId: CONNECTION_ID,
  projectKey: 'PROD',
  name: 'Production pipeline',
  ownerId: OWNER,
  createdAt: NOW,
  updatedAt: NOW,
};

const column = (id: string, name: string, kind: 'filter' | 'local'): JiraColumn => ({
  id,
  boardId: BOARD_ID,
  kind,
  name,
  jql: kind === 'filter' ? 'assignee = currentUser()' : '',
  color: '#60a5fa',
  sortOrder: 1,
  ownerId: OWNER,
  createdAt: NOW,
  updatedAt: NOW,
});

const COLUMNS = [
  column('00000000-0000-4000-8000-00000000f001', 'My tasks', 'filter'),
  column('00000000-0000-4000-8000-00000000f002', 'In review', 'local'),
];

/** The board reads everything through useJira - a full stub, board mapped. */
function contextStub(): JiraContextValue {
  return {
    connections: [CONNECTION],
    board: BOARD,
    connection: CONNECTION,
    tokenOk: true,
    auth: { connectionId: CONNECTION_ID, site: CONNECTION.site, email: CONNECTION.email },
    columns: COLUMNS,
    cardsByColumn: new Map(),
    totalsByColumn: new Map(),
    placementByKey: new Map(),
    sessionsById: new Map(),
    loading: false,
    syncError: null,
    lastSyncAt: null,
    refresh: () => {},
    moveTicket: () => {},
    openTicket: () => {},
    addColumn: () => {},
    updateColumn: () => {},
    deleteColumn: async () => {},
    reorderColumn: () => {},
    openColumnEditor: () => {},
    previewQuery: async () => ({ tickets: [], total: 0 }),
    boardColumns: [],
    moveToJiraColumn: async () => {},
    transitionsFor: async () => [],
    applyTransition: async () => ({ ticket: null }),
    issueDetail: async () => ({ error: 'not in this test' }),
    startTicketSession: async () => {},
    openTicketSession: () => {},
    openInJira: () => {},
    projectPath: '/Users/emmaw/code/production-pipeline',
  };
}

describe('the jira board columns', () => {
  it('makes every column head a drag handle, filter and bucket alike', () => {
    render(
      <JiraContext.Provider value={contextStub()}>
        <JiraBoardView />
      </JiraContext.Provider>,
    );

    // dnd-kit's attributes have to survive the context-menu trigger's Slot -
    // it clones the header and would otherwise swallow the drag listeners,
    // leaving a column that looks grabbable and never moves.
    for (const name of ['My tasks', 'In review']) {
      const handle = screen.getByText(name).closest('[aria-roledescription="sortable"]');
      expect(handle).not.toBeNull();
      expect(handle).toHaveAttribute('role', 'button');
    }
  });
});

const ticket = (key: string, summary: string): JiraTicket => ({
  key,
  summary,
  status: 'To Do',
  statusId: '1',
  statusCategory: 'new',
  issueType: 'Story',
  priority: 'Medium',
  assignee: null,
  reporter: null,
  storyPoints: null,
  sprint: null,
  components: [],
  updated: null,
});

const card = (t: JiraTicket): JiraCard => ({ ticket: t, placement: null, bucketColor: null });

const MINE = ticket('PROD-142', 'Rate-limit the webhook endpoint');
const OTHER = ticket('PROD-138', 'Retries flood the hooks route');
const OFF_BOARD = ticket('PROD-183', 'Retry webhook deliveries with jitter');

/** A board whose MY TASKS feed holds two tickets, one about webhooks. */
function searchStub(overrides: Partial<JiraContextValue> = {}): JiraContextValue {
  return {
    ...contextStub(),
    cardsByColumn: new Map([[COLUMNS[0].id, [card(MINE), card(OTHER)]]]),
    totalsByColumn: new Map([[COLUMNS[0].id, 2]]),
    previewQuery: vi.fn(async () => ({ tickets: [MINE, OFF_BOARD], total: 2 })),
    issueDetail: vi.fn(async () => ({ error: 'Issue does not exist' })),
    ...overrides,
  };
}

function renderBoard(value: JiraContextValue, query: string, onClearQuery = () => {}) {
  return render(
    <JiraContext.Provider value={value}>
      <JiraBoardView query={query} onClearQuery={onClearQuery} />
    </JiraContext.Provider>,
  );
}

describe('searching the jira board', () => {
  it('narrows every column to the matching cards and says how many are left', async () => {
    renderBoard(searchStub(), 'webhook');
    const mine = screen.getByText('My tasks').closest('[aria-roledescription="sortable"]')!;
    expect(within(mine.parentElement!).getByText('1 of 2')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 on the board match “webhook”')).toBeInTheDocument();
    // The bucket holds nothing that matches - it says so instead of inviting a drop.
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.queryByText(OTHER.summary)).toBeNull();
    // Let the debounced search settle so no update lands after the test.
    await screen.findByText(OFF_BOARD.summary);
  });

  it('lists every project ticket that matches, including ones on no column', async () => {
    const value = searchStub();
    renderBoard(value, 'webhook');
    const column = screen.getByTestId('jira-search-column');
    expect(await within(column).findByText(OFF_BOARD.summary)).toBeInTheDocument();
    expect(within(column).getByText(MINE.summary)).toBeInTheDocument();
    expect(value.previewQuery).toHaveBeenCalledWith('text ~ "webhook*"');
  });

  it('looks a typed key up directly and shows that ticket first', async () => {
    const value = searchStub({
      issueDetail: vi.fn(async () => ({
        ...OFF_BOARD,
        descriptionBlocks: [],
        comments: [],
        commentCount: 0,
      })),
    });
    renderBoard(value, 'prod-183');
    const column = screen.getByTestId('jira-search-column');
    expect(await within(column).findByText(OFF_BOARD.summary)).toBeInTheDocument();
    expect(value.issueDetail).toHaveBeenCalledWith('PROD-183');
    // A full key is not also sent as text - `text ~ "PROD 183*"` finds noise.
    expect(value.previewQuery).not.toHaveBeenCalled();
  });

  it('drops the answer to a query the user has typed past', async () => {
    let answerFirst: (v: { tickets: JiraTicket[]; total: number }) => void = () => {};
    const previewQuery = vi.fn((jql: string) =>
      jql.includes('webh')
        ? new Promise<{ tickets: JiraTicket[]; total: number }>((resolve) => {
            answerFirst = resolve;
          })
        : Promise.resolve({ tickets: [OTHER], total: 1 }),
    );
    const value = searchStub({ previewQuery });
    const { rerender } = renderBoard(value, 'webh');
    await waitFor(() => expect(previewQuery).toHaveBeenCalledTimes(1));
    rerender(
      <JiraContext.Provider value={value}>
        <JiraBoardView query="hooks" onClearQuery={() => {}} />
      </JiraContext.Provider>,
    );
    const column = screen.getByTestId('jira-search-column');
    expect(await within(column).findByText(OTHER.summary)).toBeInTheDocument();
    // The slow first answer arrives late - it must not replace the newer one.
    answerFirst({ tickets: [OFF_BOARD], total: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(within(column).queryByText(OFF_BOARD.summary)).toBeNull();
  });

  it('says Jira did not answer when the search fails', async () => {
    renderBoard(
      searchStub({ previewQuery: vi.fn(async () => ({ error: 'acme.atlassian.net: 503' })) }),
      'webhook',
    );
    expect(await screen.findByText('Jira did not answer')).toBeInTheDocument();
    expect(screen.getByText('acme.atlassian.net: 503')).toBeInTheDocument();
  });

  it('clears the search from the column head', async () => {
    const onClear = vi.fn();
    renderBoard(searchStub(), 'webhook', onClear);
    await screen.findByText(OFF_BOARD.summary);
    await userEvent.setup().click(
      within(screen.getByTestId('jira-search-column')).getByRole('button', {
        name: 'Clear search',
      }),
    );
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('shows no search column and the plain counts without a query', () => {
    renderBoard(searchStub(), '');
    expect(screen.queryByTestId('jira-search-column')).toBeNull();
    expect(screen.getByText(OTHER.summary)).toBeInTheDocument();
  });
});
