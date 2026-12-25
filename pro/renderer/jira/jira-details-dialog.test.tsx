import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JiraDetailsDialog } from './jira-details-dialog';
import { JiraContext, type JiraContextValue, type JiraTicket } from './context';
import { stubApi } from '@renderer/test-support';

const PROJECT = '/Users/emmaw/code/production-pipeline';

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

const startTicketSession = vi.fn<JiraContextValue['startTicketSession']>(async () => {});

/** The dialog reads everything through useJira - a full stub, launch spied. */
function contextStub(): JiraContextValue {
  return {
    connections: [],
    board: null,
    connection: null,
    tokenOk: true,
    auth: null,
    columns: [],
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
    issueDetail: async () => ({
      ...TICKET,
      descriptionBlocks: [],
      comments: [],
      commentCount: 0,
    }),
    startTicketSession,
    openTicketSession: () => {},
    openInJira: () => {},
    projectPath: PROJECT,
  };
}

function renderDialog(): { onClose: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn();
  render(
    <JiraContext.Provider value={contextStub()}>
      <JiraDetailsDialog ticket={TICKET} onClose={onClose} />
    </JiraContext.Provider>,
  );
  return { onClose };
}

describe('jira ticket details - the worktree and branch ticks', () => {
  beforeEach(() => {
    startTicketSession.mockClear();
    stubApi({ git: { repoRoot: vi.fn(async () => ({ root: PROJECT })) } });
  });

  const worktreeTick = (): HTMLElement =>
    screen.getByRole('checkbox', { name: /create a git worktree/i });
  const branchTick = (): HTMLElement | null =>
    screen.queryByRole('checkbox', { name: /create a branch/i });

  it('leaves both off by default and runs in the project folder', async () => {
    // Decided 2026-09-29, the same default as a local card.
    renderDialog();
    await screen.findByText('runs in production-pipeline');
    expect(worktreeTick()).toHaveAttribute('aria-checked', 'false');
    expect(branchTick()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('stays on the checked-out branch')).toBeTruthy();
  });

  it('creates the session with both off, wording matched to local tasks', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { onClose } = renderDialog();
    expect(screen.queryByText('Start session')).toBeNull();
    await user.click(await screen.findByRole('button', { name: /create session/i }));
    expect(startTicketSession).toHaveBeenCalledWith(TICKET, { worktree: false, branch: false });
    expect(onClose).toHaveBeenCalled();
  });

  it('previews the worktree branch when ticked and hides the branch tick', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderDialog();
    await user.click(await screen.findByRole('checkbox', { name: /create a git worktree/i }));
    // The branch mirrors the session name (key + summary), like a local card.
    await screen.findByText('.worktree/prod-142-rate-limit-the-webhook-endpoint');
    expect(branchTick()).toBeNull();
    await user.click(screen.getByRole('button', { name: /create session/i }));
    expect(startTicketSession).toHaveBeenCalledWith(TICKET, { worktree: true, branch: false });
  });

  it('creates the session on a new branch when the branch tick is on', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderDialog();
    await user.click(await screen.findByRole('checkbox', { name: /create a branch/i }));
    await screen.findByText('new branch prod-142-rate-limit-the-webhook-endpoint');
    await user.click(screen.getByRole('button', { name: /create session/i }));
    expect(startTicketSession).toHaveBeenCalledWith(TICKET, { worktree: false, branch: true });
  });

  it('locks the tick when the project is no git repository', async () => {
    stubApi({ git: { repoRoot: vi.fn(async () => ({ root: null })) } });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderDialog();
    // The probe answers async - the row locks once it lands.
    await waitFor(() => expect(screen.getAllByText('not a git repository')).toHaveLength(2));
    for (const tick of [worktreeTick(), branchTick()!]) {
      expect(tick).toBeDisabled();
      expect(tick).toHaveAttribute('aria-checked', 'false');
    }
    await user.click(screen.getByRole('button', { name: /create session/i }));
    // Neither was on offer - the launch must not try to cut one.
    await waitFor(() =>
      expect(startTicketSession).toHaveBeenCalledWith(TICKET, { worktree: false, branch: false }),
    );
  });

  it('passes the additional instructions to the session launch', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderDialog();
    await screen.findByText('runs in production-pipeline');
    await user.click(screen.getByLabelText(/additional instructions/i));
    await user.paste('Only touch the backend.');
    await user.click(screen.getByRole('button', { name: /create session/i }));
    expect(startTicketSession).toHaveBeenCalledWith(TICKET, {
      worktree: false,
      branch: false,
      extraPrompt: 'Only touch the backend.',
    });
  });
});
