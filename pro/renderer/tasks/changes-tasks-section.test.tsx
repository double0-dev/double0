import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JiraColumn, Task, TaskColumn } from '../db/collections';
import { GitContext, type GitContextValue } from '../changes/git-context';
import { JiraContext, type JiraContextValue, type JiraTicket } from '../jira/context';
import { TasksContext, type TasksContextValue } from './context';
import { onOpenToolRequest } from '@renderer/lib/workspace/open-tool';
import { stubApi } from '@renderer/test-support';
import { TasksSection } from './changes-tasks-section';

/**
 * The Changes dock's TASKS section:
 * it switches between the local
 * board and Jira from its header, shows the board columns the user ticks (the
 * first one until then), runs a JQL query in Jira's JQL mode, and a row's
 * menu names a branch after the task.
 */

const PROJECT = '5f0c0000-0000-4000-8000-000000000001';
const at = new Date(0);

const localColumn = (id: string, name: string): TaskColumn => ({
  id,
  boardId: 'b',
  name,
  color: '#60a5fa',
  sortOrder: 0,
  ownerId: 'o',
  createdAt: at,
  updatedAt: at,
});
const localTask = (
  id: string,
  number: number,
  title: string,
  addedBy: string | null = null,
): Task =>
  ({ id, number, title, columnId: 'c-doing', description: '', addedBy }) as unknown as Task;

const jiraColumn = (id: string, name: string, jql: string): JiraColumn => ({
  id,
  boardId: 'jb',
  kind: 'filter',
  name,
  jql,
  color: '#a1a1aa',
  sortOrder: 0,
  ownerId: 'o',
  createdAt: at,
  updatedAt: at,
});
const ticket = (key: string, summary: string, over: Partial<JiraTicket> = {}): JiraTicket => ({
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
  ...over,
});

const PROD_142 = ticket('PROD-142', 'Retry jobs with backoff');
const PROD_151 = ticket('PROD-151', 'Queue runbook', {
  status: 'In Review',
  statusCategory: 'indeterminate',
  issueType: 'Task',
});
const PROD_147 = ticket('PROD-147', 'Refresh fails on skew', { issueType: 'Bug' });

let search: ReturnType<typeof vi.fn>;
let jiraSpies: {
  startTicketSession: ReturnType<typeof vi.fn>;
  openInJira: ReturnType<typeof vi.fn>;
};
let gitSpies: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  localStorage.clear();
  search = vi.fn(async () => ({ result: { tickets: [PROD_147], total: 1 } }));
  stubApi({ jira: { search } });
  jiraSpies = { startTicketSession: vi.fn(async () => {}), openInJira: vi.fn() };
  gitSpies = {
    createBranch: vi.fn(async () => ({ ok: true, error: null })),
    checkout: vi.fn(async () => ({ ok: true, error: null })),
    revealCommit: vi.fn(async () => {}),
  };
});

// The JQL search answers through a promise: unmount and let React finish
// what it queued while this file's window still exists (see
// merge-requests-section.test.tsx for the failure this prevents).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

function mount(branches: string[] = ['main'], { agentCard = false } = {}) {
  const git = {
    cwd: '/Users/emmaw/code/production-pipeline',
    projectId: PROJECT,
    refs: {
      repo: true,
      branches: branches.map((name) => ({
        name,
        current: name === 'main',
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
    status: { repo: true, branch: 'main', detached: false, files: [] },
    busy: null,
    ...gitSpies,
  } as unknown as GitContextValue;
  const tasks = {
    board: { id: 'b' },
    columns: [localColumn('c-backlog', 'Backlog'), localColumn('c-doing', 'In progress')],
    tasksByColumn: new Map([
      [
        'c-backlog',
        [localTask('t1', 12, 'Tidy the settings dialog', agentCard ? 'agent:s1' : null)],
      ],
      ['c-doing', [localTask('t2', 13, 'Screenshot the new graph')]],
    ]),
    totalCount: 2,
    createSessionFromTask: vi.fn(async () => {}),
    openTask: vi.fn(),
  } as unknown as TasksContextValue;
  const jira = {
    board: { id: 'jb', projectKey: 'PROD' },
    connection: { site: 'acme.atlassian.net' },
    auth: { connectionId: 'c', site: 'acme.atlassian.net', email: 'emmaw@example.com' },
    tokenOk: true,
    columns: [
      jiraColumn('j-mine', 'MY TASKS', 'assignee = currentUser()'),
      jiraColumn('j-week', 'THIS WEEK', 'updated >= -7d'),
    ],
    cardsByColumn: new Map([
      ['j-mine', [{ ticket: PROD_142, placement: null, bucketColor: null }]],
      ['j-week', [{ ticket: PROD_151, placement: null, bucketColor: null }]],
    ]),
    totalsByColumn: new Map([
      ['j-mine', 1],
      ['j-week', 1],
    ]),
    previewQuery: vi.fn(async () => ({ tickets: [], total: 5 })),
    ...jiraSpies,
  } as unknown as JiraContextValue;
  render(
    <GitContext.Provider value={git}>
      <TasksContext.Provider value={tasks}>
        <JiraContext.Provider value={jira}>
          <TasksSection open onToggle={() => {}} query="" />
        </JiraContext.Provider>
      </TasksContext.Provider>
    </GitContext.Provider>,
  );
  return { user: userEvent.setup({ pointerEventsCheck: 0 }), tasks };
}

const storedView = () =>
  JSON.parse(localStorage.getItem('double0-changes-tasks-view') ?? '{}')[PROJECT];

describe('the tasks section', () => {
  it('starts on the board Tasks shows, first column only', () => {
    mount();
    expect(screen.getByText('Backlog')).toBeTruthy();
    expect(screen.getByText('Tidy the settings dialog')).toBeTruthy();
    expect(screen.getByText('#12')).toBeTruthy();
    // The second column is not ticked yet.
    expect(screen.queryByText('Screenshot the new graph')).toBeNull();
  });

  it('switches to Jira from the source chip and remembers it for the project', async () => {
    const { user } = mount();
    await user.click(screen.getByRole('button', { name: 'Task source' }));
    await user.click(await screen.findByRole('menuitem', { name: /PROD · acme\.atlassian\.net/ }));
    expect(await screen.findByText('Retry jobs with backoff')).toBeTruthy();
    expect(screen.getByText('PROD-142')).toBeTruthy();
    expect(screen.getByText('MY TASKS')).toBeTruthy();
    expect(storedView()).toMatchObject({ source: 'jira', mode: 'columns' });
  });

  it('shows the columns ticked in the view options', async () => {
    localStorage.setItem(
      'double0-changes-tasks-view',
      JSON.stringify({ [PROJECT]: { source: 'jira', mode: 'columns' } }),
    );
    const { user } = mount();
    expect(screen.queryByText('Queue runbook')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'View options' }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: /THIS WEEK/ }));
    expect(await screen.findByText('Queue runbook')).toBeTruthy();
    expect(storedView().columns.jira).toEqual(['j-mine', 'j-week']);
  });

  it('runs the JQL filter against the board project instead of the columns', async () => {
    localStorage.setItem(
      'double0-changes-tasks-view',
      JSON.stringify({ [PROJECT]: { source: 'jira', mode: 'jql', jql: 'issuetype = Bug' } }),
    );
    mount();
    expect(await screen.findByText('Refresh fails on skew')).toBeTruthy();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ site: 'acme.atlassian.net' }), {
      jql: 'issuetype = Bug',
      projectKey: 'PROD',
      withCount: true,
    });
    expect(screen.queryByText('Retry jobs with backoff')).toBeNull();
  });

  it('re-runs the JQL query on the board cadence', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      localStorage.setItem(
        'double0-changes-tasks-view',
        JSON.stringify({ [PROJECT]: { source: 'jira', mode: 'jql', jql: 'issuetype = Bug' } }),
      );
      mount();
      await screen.findByText('Refresh fails on skew');
      expect(search).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(45_000);
      });
      await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a new branch after the task and creates it', async () => {
    localStorage.setItem(
      'double0-changes-tasks-view',
      JSON.stringify({ [PROJECT]: { source: 'jira', mode: 'columns' } }),
    );
    const { user } = mount();
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getByText('Retry jobs with backoff'),
    });
    await user.click(await screen.findByRole('menuitem', { name: 'Create branch for PROD-142…' }));
    const dialog = await screen.findByRole('dialog', { name: 'New branch' });
    expect(within(dialog).getByRole('textbox')).toHaveValue('prod-142-retry-jobs-with-backoff');
    await user.click(within(dialog).getByRole('button', { name: 'Create branch' }));
    expect(gitSpies.createBranch).toHaveBeenCalledWith(
      'prod-142-retry-jobs-with-backoff',
      true,
      undefined,
    );
  });

  it('links a task to the branch carrying its key', async () => {
    localStorage.setItem(
      'double0-changes-tasks-view',
      JSON.stringify({
        [PROJECT]: { source: 'jira', mode: 'columns', columns: { jira: ['j-week'] } },
      }),
    );
    const { user } = mount(['main', 'prod-151-queue-runbook']);
    expect(screen.getByLabelText('Branch prod-151-queue-runbook')).toBeTruthy();
    await user.click(screen.getByText('Queue runbook'));
    expect(gitSpies.revealCommit).toHaveBeenCalledWith('prod-151-queue-runbook');
    await user.pointer({ keys: '[MouseRight]', target: screen.getByText('Queue runbook') });
    await user.click(
      await screen.findByRole('menuitem', { name: 'Check out prod-151-queue-runbook' }),
    );
    expect(gitSpies.checkout).toHaveBeenCalledWith('prod-151-queue-runbook');
  });

  it('starts a session on a local task through the board', async () => {
    const { user, tasks } = mount();
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getByText('Tidy the settings dialog'),
    });
    await user.click(await screen.findByRole('menuitem', { name: 'Start a session on #12…' }));
    await waitFor(() => expect(tasks.createSessionFromTask).toHaveBeenCalled());
  });

  it('marks a local task an agent added', () => {
    mount(['main'], { agentCard: true });
    expect(screen.getByTestId('task-agent-mark').textContent).toBe('added by an agent');
    cleanup();
    mount();
    expect(screen.queryByTestId('task-agent-mark')).toBeNull();
  });

  it('points at the Tasks tool when there is no board to show', async () => {
    localStorage.setItem(
      'double0-changes-tasks-view',
      JSON.stringify({ [PROJECT]: { source: 'jira', mode: 'columns' } }),
    );
    const git = {
      cwd: '/Users/emmaw/code/production-pipeline',
      projectId: PROJECT,
      refs: null,
      status: null,
      busy: null,
    } as unknown as GitContextValue;
    render(
      <GitContext.Provider value={git}>
        <JiraContext.Provider value={{ board: null, columns: [] } as unknown as JiraContextValue}>
          <TasksSection open onToggle={() => {}} query="" />
        </JiraContext.Provider>
      </GitContext.Provider>,
    );
    const asked = vi.fn();
    const off = onOpenToolRequest(asked);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open Tasks' }));
    expect(asked).toHaveBeenCalledWith('tasks');
    off();
  });
});
