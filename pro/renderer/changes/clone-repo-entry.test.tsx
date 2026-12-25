import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitContextValue } from './git-context';
import { CloneRepoContext, type CloneRepoTarget, type RepoGroup } from './clone-repo';
import { RepoChoiceContext, NO_REPO_CHOICE } from '@renderer/lib/git/repo-choice';
import { stubApi } from '@renderer/test-support';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import { CloneRepoEntry, CloneRepoHeaderButton } from './clone-repo-entry';

/**
 * The Changes empty state's Clone button:
 * which button shows, what the dialog sends main (provider, repo path, folder,
 * never a URL) and what each landing does to the view - a refresh for a clone
 * into the folder itself, a picked child repo, a new project elsewhere.
 */

const mocks = vi.hoisted(() => ({
  states: null as unknown,
  navigate: vi.fn(),
  openSettings: vi.fn(),
  createProject: vi.fn(() => 'new-project-id'),
}));
vi.mock('../integrations/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/state')>()),
  useIntegrationStates: () => mocks.states,
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@renderer/lib/settings/open-settings', () => ({
  requestOpenSettings: mocks.openSettings,
}));
vi.mock('@renderer/lib/project-actions', () => ({ createProject: mocks.createProject }));

const PROJECT = '/Users/emmaw/code/acme';
const TARGET: CloneRepoTarget = {
  projectId: 'p1',
  projectFolder: PROJECT,
  folder: PROJECT,
  worktree: false,
};

const GROUPS: RepoGroup[] = [
  {
    owner: 'emmaw',
    personal: true,
    repos: [
      {
        provider: 'github',
        repoPath: 'emmaw/notes',
        folderName: 'notes',
        displayName: 'notes',
        owner: 'emmaw',
        description: null,
        private: true,
        archived: false,
        webUrl: null,
        updatedAt: null,
      },
    ],
  },
  {
    owner: 'acme',
    personal: false,
    repos: [
      {
        provider: 'github',
        repoPath: 'acme/production-pipeline',
        folderName: 'production-pipeline',
        displayName: 'production-pipeline',
        owner: 'acme',
        description: 'CI for acme',
        private: false,
        archived: false,
        webUrl: null,
        updatedAt: null,
      },
    ],
  },
];

const connected = (github: boolean): unknown => ({
  github: { connected: github },
  gitlab: { connected: false },
});

const refresh = vi.fn();
const reload = vi.fn();
const select = vi.fn();

type FolderState = 'missing' | 'empty' | 'not-empty';
let parentState: FolderState;
let targetState: FolderState;
let cloneResult: { path?: string; error?: string; code?: string };

type ProgressListener = (
  id: string,
  p: {
    phase: 'preparing' | 'receiving' | 'resolving' | 'checkout';
    percent: number;
    overall: number;
  },
) => void;
const progressListeners = new Set<ProgressListener>();

function api() {
  progressListeners.clear();
  const hostingRepos = {
    list: vi.fn(async () => ({ login: 'emmaw', groups: GROUPS, truncated: false })),
    target: vi.fn(async (parent: string, name: string | null, intoFolder: boolean) => ({
      target: intoFolder ? parent : `${parent}/${name}`,
      state: intoFolder ? parentState : targetState,
      parentState,
    })),
    clone: vi.fn(async () => cloneResult),
    cancelClone: vi.fn(async () => ({ ok: true })),
    onCloneProgress: vi.fn((cb: ProgressListener) => {
      progressListeners.add(cb);
      return () => progressListeners.delete(cb);
    }),
  };
  stubApi({ hostingRepos, selectDirectory: vi.fn(async () => null) });
  return hostingRepos;
}

function renderEntry(
  target: CloneRepoTarget | null = TARGET,
  opts: { header?: boolean; repo?: boolean; childRepos?: string[] } = {},
): void {
  const git = {
    error: null,
    refresh,
    status: opts.repo ? { repo: true } : { repo: false },
  } as unknown as GitContextValue;
  const repos = (opts.childRepos ?? []).map((name) => ({ name, path: `${PROJECT}/${name}` }));
  const wrap = ({ children }: { children: ReactNode }) => (
    <GitContext.Provider value={git}>
      <RepoChoiceContext.Provider
        value={{
          git: { ...NO_REPO_CHOICE, repos, reload, select },
        }}
      >
        <CloneRepoContext.Provider value={target}>{children}</CloneRepoContext.Provider>
      </RepoChoiceContext.Provider>
    </GitContext.Provider>
  );
  render(opts.header ? <CloneRepoHeaderButton /> : <CloneRepoEntry />, { wrapper: wrap });
}

beforeEach(() => {
  mocks.navigate.mockClear();
  mocks.openSettings.mockClear();
  mocks.createProject.mockClear();
  refresh.mockClear();
  reload.mockClear();
  select.mockClear();
  mocks.states = connected(true);
  parentState = 'not-empty';
  targetState = 'missing';
  cloneResult = { path: `${PROJECT}/production-pipeline` };
});

// The dialog answers through promises; let the last of them land before the
// environment goes (CLAUDE.md: a queued update fails another file).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

/** Clone turns on once main has said where the pick would land. */
async function clickClone(): Promise<void> {
  const button = screen.getByRole('button', { name: 'Clone' });
  await waitFor(() => expect(button).toBeEnabled());
  await user().click(button);
}

async function pick(name: string): Promise<void> {
  await user().click(await screen.findByRole('option', { name: new RegExp(name) }));
}

describe('CloneRepoEntry', () => {
  it('sends the user to Settings › Integrations when no account is connected', async () => {
    mocks.states = connected(false);
    api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Connect GitHub or GitLab to clone' }));
    expect(mocks.openSettings).toHaveBeenCalledWith('integrations');
  });

  it('offers nothing without a target (a torn-off window) or for a worktree session', () => {
    api();
    renderEntry(null);
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    renderEntry({ ...TARGET, worktree: true });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lists the repos by owner, searches them, and clones the pick into a child folder', async () => {
    const hosting = api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));

    const list = await screen.findByRole('listbox', { name: 'Repositories' });
    expect(
      within(list)
        .getAllByRole('group')
        .map((g) => g.getAttribute('aria-label')),
    ).toEqual(['emmaw', 'acme']);
    await user().type(screen.getByRole('textbox', { name: 'Search repositories' }), 'pipe');
    expect(within(list).queryByRole('option', { name: /notes/ })).toBeNull();

    // Nothing picked yet: Clone stays off.
    expect(screen.getByRole('button', { name: 'Clone' })).toBeDisabled();
    await pick('production-pipeline');
    expect(
      await screen.findByText(`${PROJECT}/production-pipeline`, { exact: false }),
    ).toBeInTheDocument();
    // The project folder holds files: no "straight into" choice.
    expect(screen.queryByRole('checkbox')).toBeNull();

    await clickClone();
    await waitFor(() => expect(select).toHaveBeenCalledWith(`${PROJECT}/production-pipeline`));
    expect(hosting.clone).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'github',
        repoPath: 'acme/production-pipeline',
        parent: PROJECT,
        name: 'production-pipeline',
        intoFolder: false,
      }),
    );
    // The picker re-lists before it is asked to pick the new repo.
    expect(reload).toHaveBeenCalled();
    expect(reload.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('clones straight into an empty project folder by default and refreshes the view', async () => {
    parentState = 'empty';
    cloneResult = { path: PROJECT };
    const hosting = api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    const into = await screen.findByRole('checkbox', { name: 'Clone directly into this folder' });
    await waitFor(() => expect(into).toBeChecked());
    await pick('notes');
    await clickClone();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(hosting.clone).toHaveBeenCalledWith(
      expect.objectContaining({ parent: PROJECT, name: null, intoFolder: true }),
    );
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('keeps Clone off while the destination is not empty', async () => {
    targetState = 'not-empty';
    api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await pick('production-pipeline');
    expect(
      await screen.findByText('That folder already exists and is not empty.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clone' })).toBeDisabled();
  });

  it('makes a project of a clone that landed outside this one and opens it', async () => {
    cloneResult = { path: '/Users/emmaw/elsewhere/production-pipeline' };
    api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await pick('production-pipeline');
    const field = screen.getByDisplayValue(PROJECT);
    await user().clear(field);
    await user().paste('/Users/emmaw/elsewhere');
    await clickClone();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/workspace/$projectId',
        params: { projectId: 'new-project-id' },
      }),
    );
    expect(mocks.createProject).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'production-pipeline',
        path: '/Users/emmaw/elsewhere/production-pipeline',
      }),
    );
  });

  // A remote project's entry is back - the clone runs on its
  // host, and a clone beside the project becomes a project on that host.
  it('clones onto the project host and makes a project there of a clone beside it', async () => {
    const BOX = '/home/emmaw/acme';
    cloneResult = { path: '/home/emmaw/production-pipeline' };
    applyHostStatuses([{ id: 'h1', state: 'connected', facts: { home: '/home/emmaw' } } as never]);
    const repos = api();
    renderEntry(
      { projectId: 'p-box', projectFolder: BOX, folder: BOX, worktree: false, hostId: 'h1' },
      {
        header: true,
        repo: true,
      },
    );
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await pick('production-pipeline');
    expect(screen.getByDisplayValue('/home/emmaw')).toBeTruthy();
    await clickClone();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalled());
    expect(repos.clone).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: 'h1', transport: 'ssh', parent: '/home/emmaw' }),
    );
    expect(mocks.createProject).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/home/emmaw/production-pipeline', hostId: 'h1' }),
    );
    resetHostStatusesForTest();
  });

  it('shows the running clone’s progress, ignoring reports of another clone', async () => {
    // The clone stays in flight until the test lets it finish.
    let finish: (r: { path: string }) => void = () => {};
    const hosting = api();
    hosting.clone.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await pick('production-pipeline');
    await clickClone();

    // Before git reports anything.
    expect(await screen.findByText('Connecting…')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Clone progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');

    const id = (hosting.clone.mock.calls[0] as unknown as [{ id: string }])[0].id;
    act(() => {
      for (const cb of progressListeners) {
        cb(id, { phase: 'receiving', percent: 45, overall: 44 });
        // Another clone's report landing after ours must not move this bar.
        cb('another-clone', { phase: 'checkout', percent: 100, overall: 100 });
      }
    });
    expect(screen.getByText('Downloading - 45%')).toBeInTheDocument();
    expect(bar).toHaveAttribute('aria-valuenow', '44');

    await act(async () => finish({ path: `${PROJECT}/production-pipeline` }));
    await waitFor(() => expect(select).toHaveBeenCalled());
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('shows why a clone failed and keeps the dialog open', async () => {
    cloneResult = {
      error: 'Repository not found, or this account has no access to it.',
      code: 'EGIT',
    };
    api();
    renderEntry();
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await pick('production-pipeline');
    await clickClone();
    expect(
      await screen.findByText('Repository not found, or this account has no access to it.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });
});

describe('CloneRepoHeaderButton', () => {
  const folderField = (): HTMLInputElement =>
    screen.getByRole('textbox', { name: /where to clone to/i }) as HTMLInputElement;

  it('starts beside a project that is a checkout itself, never inside the open repo', async () => {
    cloneResult = { path: '/Users/emmaw/code/production-pipeline' };
    const hosting = api();
    renderEntry(TARGET, { header: true, repo: true });
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await screen.findByRole('listbox', { name: 'Repositories' });
    expect(folderField().value).toBe('/Users/emmaw/code');
    await pick('production-pipeline');
    await clickClone();
    // Beside the project = a project of its own.
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
    expect(hosting.clone).toHaveBeenCalledWith(
      expect.objectContaining({ parent: '/Users/emmaw/code', name: 'production-pipeline' }),
    );
  });

  it('starts in the project folder of a folder-of-repos project and picks the new repo', async () => {
    api();
    renderEntry(
      { ...TARGET, folder: `${PROJECT}/api` },
      { header: true, repo: true, childRepos: ['api', 'web'] },
    );
    await user().click(screen.getByRole('button', { name: 'Clone repository' }));
    await screen.findByRole('listbox', { name: 'Repositories' });
    expect(folderField().value).toBe(PROJECT);
    await pick('production-pipeline');
    await clickClone();
    await waitFor(() => expect(select).toHaveBeenCalledWith(`${PROJECT}/production-pipeline`));
  });

  it('shows for a worktree session too', () => {
    api();
    renderEntry({ ...TARGET, worktree: true }, { header: true, repo: true });
    expect(screen.getByRole('button', { name: 'Clone repository' })).toBeInTheDocument();
  });

  it('leads to Settings › Integrations when no account is connected', async () => {
    mocks.states = connected(false);
    api();
    renderEntry(TARGET, { header: true, repo: true });
    await user().click(screen.getByRole('button', { name: 'Connect GitHub or GitLab to clone' }));
    expect(mocks.openSettings).toHaveBeenCalledWith('integrations');
  });

  it('is not there in a torn-off window', () => {
    api();
    renderEntry(null, { header: true, repo: true });
    expect(screen.queryByRole('button')).toBeNull();
  });
});
