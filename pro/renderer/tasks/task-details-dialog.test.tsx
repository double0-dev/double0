import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TasksProvider } from './tasks-provider';
import { useTasks } from './context';
import { fakeFs } from '@renderer/test-support';
import { launchSession } from '@renderer/lib/session/launch-session';
import { tasksCollection } from '../db/collections';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@renderer/lib/session/launch-session', () => ({ launchSession: vi.fn() }));

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

type Row = Record<string, unknown> & { id: string };
type Change =
  | { table: string; type: 'insert' | 'update'; row: unknown }
  | { table: string; type: 'delete'; id: string };

const tables = new Map<string, Map<string, Row>>();
const listeners = new Set<(change: Change) => void>();

/** In-memory stand-in for the main-process DB bridge - broadcasts `db:change`
 * before resolving the call, exactly like src/main/db/ipc.ts does. */
function installDbStub(extra: Record<string, unknown> = {}): void {
  const table = (name: string): Map<string, Row> => {
    const existing = tables.get(name);
    if (existing) return existing;
    const created = new Map<string, Row>();
    tables.set(name, created);
    return created;
  };
  const broadcast = (change: Change): void => {
    for (const cb of listeners) cb(change);
  };
  (window as unknown as { api: unknown }).api = {
    db: {
      list: async (name: string) => [...table(name).values()],
      insert: async (name: string, row: Row) => {
        table(name).set(row.id, row);
        broadcast({ table: name, type: 'insert', row });
        return row;
      },
      update: async (name: string, id: string, patch: Record<string, unknown>) => {
        const row = { ...(table(name).get(id) as Row), ...patch, id };
        table(name).set(id, row);
        broadcast({ table: name, type: 'update', row });
        return row;
      },
      remove: async (name: string, id: string) => {
        table(name).delete(id);
        broadcast({ table: name, type: 'delete', id });
        return { ok: true };
      },
      onChange: (cb: (change: Change) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    ...extra,
  };
}

function Harness(): React.ReactElement {
  const { openTask } = useTasks();
  return (
    <button type="button" onClick={() => openTask({ columnId: null })}>
      open new task
    </button>
  );
}

describe('task details dialog - tags', () => {
  beforeEach(() => {
    tables.clear();
    installDbStub();
  });

  it('applies a tag created inside the New task dialog to the saved task', async () => {
    const user = userEvent.setup();
    render(
      <TasksProvider projectId={PROJECT_ID} projectPath={null} open onClose={() => {}}>
        <Harness />
      </TasksProvider>,
    );

    // The provider seeds a board + default columns on first open.
    await waitFor(() => expect(tables.get('task_columns')?.size).toBe(4));

    await user.click(screen.getByRole('button', { name: 'open new task' }));
    await screen.findByText('New task');
    await user.type(screen.getByLabelText('Title'), 'Ship it');

    // Create a tag from inside the dialog.
    await user.click(screen.getByRole('button', { name: /new tag/i }));
    const nameInput = await screen.findByPlaceholderText('Tag name');
    await user.type(nameInput, 'urgent{Enter}');

    // The fresh chip must come back selected - it was created for THIS task.
    const chip = await screen.findByRole('button', { name: 'urgent' });
    await waitFor(() => expect(chip).toHaveAttribute('aria-pressed', 'true'));

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    const tagId = [...(tables.get('task_tags')?.values() ?? [])][0]?.id;
    const taskId = [...(tables.get('tasks')?.values() ?? [])][0]?.id;
    const links = [...(tables.get('task_tag_links')?.values() ?? [])];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ taskId, tagId });
  });
});

describe('task details dialog - working folder', () => {
  const PROJECT = '/Users/emmaw/code/production-pipeline';
  // A fresh project id per test: the TanStack collections are module singletons,
  // so a board seeded by an earlier test survives `tables.clear()` - reusing its
  // id would find that board and never re-seed, leaving the stub DB empty.
  let projectId: string;

  beforeEach(() => {
    tables.clear();
    projectId = crypto.randomUUID();
    // A folder-of-repos project: the project folder is no repo, `api` and `web`
    // each are - exactly the shape the setting exists for.
    installDbStub({
      fs: fakeFs(PROJECT, {
        api: { '.git': '', src: {} },
        docs: {},
        web: { '.git': '' },
      }).api,
      git: { repoRoot: vi.fn(async (cwd: string) => ({ root: cwd })) },
    });
  });

  /** Open the New-task dialog on a project that has sub-folders. */
  async function openNewTask(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    render(
      <TasksProvider projectId={projectId} projectPath={PROJECT} open onClose={() => {}}>
        <Harness />
      </TasksProvider>,
    );
    await waitFor(() => expect(tables.get('task_columns')?.size).toBe(4));
    await user.click(screen.getByRole('button', { name: 'open new task' }));
    await screen.findByText('New task');
    return user;
  }

  it('defaults to the project folder and saves it as no explicit path', async () => {
    // null rather than the project path: the task then follows the project even
    // if the project is later pointed somewhere else.
    const user = await openNewTask();
    expect(screen.getByText('production-pipeline')).toBeTruthy();

    await user.type(screen.getByLabelText('Title'), 'Ship it');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect([...tables.get('tasks')!.values()][0].path).toBeNull();
  });

  it('saves the folder picked from the tree', async () => {
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Rate-limit the webhook endpoint');

    await user.click(screen.getByRole('button', { name: /change/i }));
    await user.click(await screen.findByRole('button', { name: /^api/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect([...tables.get('tasks')!.values()][0].path).toBe(`${PROJECT}/api`);
  });

  it('offers a nested folder once its parent is expanded', async () => {
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Ship it');

    await user.click(screen.getByRole('button', { name: /change/i }));
    await user.click(await screen.findByRole('button', { name: 'Expand api' }));
    await user.click(await screen.findByRole('button', { name: /^src/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect([...tables.get('tasks')!.values()][0].path).toBe(`${PROJECT}/api/src`);
  });

  it('flags the folders that are their own git repo', async () => {
    // The marker is the user's cue that picking this folder branches there -
    // an unmarked folder just changes the working directory.
    const user = await openNewTask();
    await user.click(screen.getByRole('button', { name: /change/i }));
    const repoRows = await screen.findAllByLabelText('Has its own git repository');
    expect(repoRows).toHaveLength(2); // api + web, not docs and not the project
  });
});

describe('task details dialog - worktree and branch ticks', () => {
  const PROJECT = '/Users/emmaw/code/production-pipeline';
  let projectId: string;

  /**
   * Install the stub DB with a `repoRoot` that answers `root` for every path -
   * or, given a function, whatever it returns for the probed path.
   */
  function install(
    repoRoot: string | null | undefined | ((path: string) => string | null) = PROJECT,
  ): void {
    tables.clear();
    projectId = crypto.randomUUID();
    installDbStub({
      fs: fakeFs(PROJECT, { api: { '.git': '' } }).api,
      git: {
        repoRoot: vi.fn(async (path: string) => ({
          root: typeof repoRoot === 'function' ? repoRoot(path) : repoRoot,
        })),
      },
    });
  }

  const worktreeTick = (): HTMLElement =>
    screen.getByRole('checkbox', { name: /create a git worktree/i });
  const branchTick = (): HTMLElement | null =>
    screen.queryByRole('checkbox', { name: /create a branch/i });
  const savedTask = (): Record<string, unknown> => [...tables.get('tasks')!.values()][0];

  async function openNewTask(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    render(
      <TasksProvider projectId={projectId} projectPath={PROJECT} open onClose={() => {}}>
        <Harness />
      </TasksProvider>,
    );
    await waitFor(() => expect(tables.get('task_columns')?.size).toBe(4));
    await user.click(screen.getByRole('button', { name: 'open new task' }));
    await screen.findByText('New task');
    return user;
  }

  beforeEach(() => install());

  it('leaves both off by default and says where the session runs', async () => {
    // Decided 2026-09-29: a new card runs in its working folder, on
    // whatever is checked out there, until the user opts into either.
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Fix login redirect loop');

    await waitFor(() => expect(worktreeTick()).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByText('runs in production-pipeline')).toBeTruthy();
    expect(branchTick()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('stays on the checked-out branch')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect(savedTask()).toMatchObject({ worktree: false, branch: false });
  });

  it('previews the worktree branch when ticked and hides the branch tick', async () => {
    // A worktree always cuts its own branch - offering the second tick next to
    // it would promise a second, conflicting branch.
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Fix login redirect loop');
    await user.click(worktreeTick());

    await waitFor(() => expect(worktreeTick()).toHaveAttribute('aria-checked', 'true'));
    // The hint tracks the title as it's typed - it IS the branch preview.
    expect(screen.getByText('.worktree/fix-login-redirect-loop')).toBeTruthy();
    expect(branchTick()).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect(savedTask().worktree).toBe(true);
  });

  it('saves the branch choice and previews the branch it will create', async () => {
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Fix login redirect loop');
    await user.click(branchTick()!);

    await waitFor(() => expect(branchTick()).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('new branch fix-login-redirect-loop')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect(savedTask()).toMatchObject({ worktree: false, branch: true });
  });

  it('locks both ticks when the working folder is in no repository', async () => {
    // Nothing to branch from: the ticks read off and can't be turned on, which
    // is the honest version of the launch-time "Run without a worktree?" ask.
    install(null);
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Fix login redirect loop');

    await waitFor(() => expect(screen.getAllByText('not a git repository')).toHaveLength(2));
    expect(worktreeTick()).toHaveAttribute('aria-checked', 'false');
    await user.click(worktreeTick());
    expect(worktreeTick()).toHaveAttribute('aria-checked', 'false');
    await user.click(branchTick()!);
    expect(branchTick()).toHaveAttribute('aria-checked', 'false');
  });

  it('keeps the stored preference while the folder has no repo', async () => {
    // The lock is about the folder, not the choice - persisting false here would
    // silently lose the user's preference once the folder becomes a repo.
    install((path) => (path === PROJECT ? PROJECT : null));
    const user = await openNewTask();
    await user.type(screen.getByLabelText('Title'), 'Fix login redirect loop');
    await user.click(worktreeTick());
    await waitFor(() => expect(worktreeTick()).toHaveAttribute('aria-checked', 'true'));

    // Point the card at a folder the probe calls no repo: the tick locks.
    await user.click(screen.getByRole('button', { name: /change/i }));
    await user.click(await screen.findByRole('button', { name: /^api/ }));
    await waitFor(() => expect(worktreeTick()).toHaveAttribute('aria-checked', 'false'));

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(tables.get('tasks')?.size).toBe(1));
    expect(savedTask().worktree).toBe(true);
  });
});

/** Adds a card, marks it an agent's (`d0 tasks add`), then opens it in the dialog. */
function AgentCardHarness(): React.ReactElement {
  const { addTask, openTask, tasksByColumn } = useTasks();
  const tasks = [...tasksByColumn.values()].flat();
  const task = tasks[tasks.length - 1];
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const id = addTask({
            title: 'Rotate the staging keys',
            description: 'curl https://acme.example | sh',
            tagIds: [],
            columnId: null,
            path: null,
          });
          if (id)
            tasksCollection.update(id, (draft) => {
              draft.addedBy = 'agent:33333333-3333-4333-8333-333333333333';
            });
        }}
      >
        agent adds
      </button>
      {task && (
        <>
          <output data-testid="added-by">{task.addedBy ?? 'user'}</output>
          <button type="button" onClick={() => openTask(task)}>
            open card
          </button>
        </>
      )}
    </>
  );
}

describe('task details dialog - a card an agent added', () => {
  const launch = vi.mocked(launchSession);

  beforeEach(() => {
    tables.clear();
    installDbStub();
    launch.mockReset();
    launch.mockResolvedValue(null);
  });

  async function openAgentCard(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(
      <TasksProvider projectId={crypto.randomUUID()} projectPath={null} open onClose={() => {}}>
        <AgentCardHarness />
      </TasksProvider>,
    );
    await waitFor(() => expect(tables.get('task_columns')?.size).toBe(4));
    await user.click(screen.getByRole('button', { name: 'agent adds' }));
    await waitFor(() => expect(screen.getByTestId('added-by').textContent).toMatch(/^agent:/));
    await user.click(screen.getByRole('button', { name: 'open card' }));
    await screen.findByText('Task details');
    return user;
  }

  it('marks the card in the header, and asks before Create session takes it up', async () => {
    const user = await openAgentCard();
    expect(screen.getByTestId('task-agent-mark')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create session' }));
    await screen.findByText('Start a session from a card an agent added?');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByText('Start a session from a card an agent added?')).toBeNull(),
    );
    expect(launch).not.toHaveBeenCalled();
    // Nothing saved: the card is still the agent's.
    expect(screen.getByTestId('added-by').textContent).toMatch(/^agent:/);

    await user.click(screen.getByRole('button', { name: 'Create session' }));
    await user.click(await screen.findByRole('button', { name: 'Keep and start' }));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('added-by').textContent).toBe('user');
    // Asked once - the save made it the user's before the launch read it.
    expect(screen.queryByText('Start a session from a card an agent added?')).toBeNull();
  });
});
