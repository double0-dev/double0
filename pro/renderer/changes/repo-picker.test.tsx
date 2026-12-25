import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { GitContext, type GitStatusValue } from '@renderer/lib/git/context';
import { NO_REPO_CHOICE, RepoChoiceContext, type RepoChoice } from '@renderer/lib/git/repo-choice';
import { RepoPicker } from './repo-picker';

const ACME = '/Users/emmaw/code/acme';
const API = { name: 'api', path: `${ACME}/api` };
const WEB = { name: 'web', path: `${ACME}/web` };
const MOBILE = { name: 'mobile', path: `${ACME}/mobile` };

/** A status payload with `files` changed files and `ahead` unpushed commits. */
function statusOf(files: number, ahead: number, upstream: string | null = 'origin/main') {
  return {
    repo: true,
    detached: false,
    upstream,
    ahead,
    behind: 0,
    files: Array.from({ length: files }, (_, i) => ({ path: `f${i}.ts` })),
  };
}

let gitStatus: ReturnType<typeof vi.fn>;
beforeEach(() => {
  gitStatus = vi.fn(async () => ({ status: statusOf(0, 0) }));
  stubApi({ git: { status: gitStatus } });
});

// The menu's per-repo reads resolve through promises: let them settle before
// the environment goes (CLAUDE.md › a queued React update fails another file).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

/** Render the Changes picker with `choice`; Pipelines gets `pipelines`. */
function renderPicker(choice: Partial<RepoChoice>, pipelines: RepoChoice = NO_REPO_CHOICE) {
  const value: RepoChoice = {
    repos: [],
    selected: null,
    select: vi.fn(),
    reload: vi.fn(),
    ...choice,
  };
  render(
    <RepoChoiceContext.Provider value={{ git: value, pipelines }}>
      <RepoPicker tool="git" />
    </RepoChoiceContext.Provider>,
  );
  return value;
}

describe('RepoPicker - the Changes / Pipelines repo row', () => {
  it('stays out of the way when the folder is a repo itself', () => {
    renderPicker({});
    expect(screen.queryByLabelText('Repository')).toBeNull();
  });

  it('shows the picked repo and switches to another', async () => {
    const choice = renderPicker({ repos: [API, WEB], selected: API.path });
    expect(screen.getByLabelText('Repository').textContent).toContain('api');
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByLabelText('Repository'));
    // Opening re-lists: a stack cloned since the view opened shows up.
    expect(choice.reload).toHaveBeenCalled();
    await user.click(await screen.findByRole('menuitemradio', { name: 'web' }));
    expect(choice.select).toHaveBeenCalledWith(WEB.path);
  });

  it('shows each tool its own list', () => {
    // Pipelines offers only `web` (the one repo with Pipelines on), Changes
    // both - the pickers must not share one list.
    const pipelines: RepoChoice = { ...NO_REPO_CHOICE, repos: [WEB], selected: WEB.path };
    render(
      <RepoChoiceContext.Provider
        value={{
          git: { ...NO_REPO_CHOICE, repos: [API, WEB], selected: API.path },
          pipelines,
        }}
      >
        <div data-testid="changes">
          <RepoPicker tool="git" />
        </div>
        <div data-testid="pipelines">
          <RepoPicker tool="pipelines" />
        </div>
      </RepoChoiceContext.Provider>,
    );
    expect(screen.getByTestId('changes').textContent).toContain('api');
    expect(screen.getByTestId('changes').textContent).toContain('2 repos');
    expect(screen.getByTestId('pipelines').textContent).toContain('web');
    expect(screen.getByTestId('pipelines').textContent).toContain('1 repo');
  });
});

describe('RepoPicker - what each repo has not pushed', () => {
  /** Render the Changes picker inside a git context whose live status is the
   * picked repo's. */
  function renderWithGit(live: ReturnType<typeof statusOf>, choice: Partial<RepoChoice>) {
    const value: RepoChoice = { ...NO_REPO_CHOICE, select: vi.fn(), reload: vi.fn(), ...choice };
    render(
      <GitContext.Provider value={{ status: live } as unknown as GitStatusValue}>
        <RepoChoiceContext.Provider value={{ git: value, pipelines: NO_REPO_CHOICE }}>
          <RepoPicker tool="git" />
        </RepoChoiceContext.Provider>
      </GitContext.Provider>,
    );
  }

  it('shows the picked repo its unpushed commits on the closed row', () => {
    renderWithGit(statusOf(7, 2), { repos: [API, WEB], selected: API.path });
    const trigger = screen.getByLabelText('Repository');
    // Only the ↑N: the dock head already carries the file count.
    expect(within(trigger).getByLabelText('2 commits not pushed')).toHaveTextContent('2');
    expect(trigger.querySelector('[data-repo-files]')).toBeNull();
  });

  it('marks every repo in the open menu with its own files and commits', async () => {
    gitStatus.mockImplementation(async (cwd: string) => ({
      status: cwd === MOBILE.path ? statusOf(0, 1) : statusOf(3, 0),
    }));
    renderWithGit(statusOf(7, 2), { repos: [API, MOBILE, WEB], selected: API.path });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByLabelText('Repository'));
    // The picked repo reads the live status; only the others are asked for.
    expect(gitStatus.mock.calls.map(([cwd]) => cwd).sort()).toEqual([MOBILE.path, WEB.path]);
    expect(
      await screen.findByRole('menuitemradio', {
        name: 'api, 7 changed files · 2 commits not pushed',
      }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('menuitemradio', { name: 'mobile, 1 commit not pushed' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('menuitemradio', { name: 'web, 3 changed files' }),
    ).toBeInTheDocument();
  });

  it('leaves a repo in sync unmarked, and the Pipelines picker without marks', async () => {
    const pipelines: RepoChoice = {
      ...NO_REPO_CHOICE,
      repos: [API, WEB],
      selected: API.path,
      reload: vi.fn(),
    };
    render(
      <GitContext.Provider value={{ status: statusOf(4, 4) } as unknown as GitStatusValue}>
        <RepoChoiceContext.Provider value={{ git: NO_REPO_CHOICE, pipelines }}>
          <RepoPicker tool="pipelines" />
        </RepoChoiceContext.Provider>
      </GitContext.Provider>,
    );
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByLabelText('Repository'));
    // Pipelines is about CI, not local work - and never reads git status.
    expect(await screen.findByRole('menuitemradio', { name: 'api' })).toBeInTheDocument();
    expect(gitStatus).not.toHaveBeenCalled();
  });
});
