import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangesCommitPanel } from './changes-commit-panel';
import { GitProvider } from './git-provider';
import type { GitStatus } from '@renderer/lib/git/types';
import { GitContext, type GitContextValue } from './git-context';
import { stubApi } from '@renderer/test-support';

/**
 * The commit panel's identity warning: main pins the connected account's
 * identity into a Git-ticked project's local git config, so a differing
 * effective `user.email` means something overrode it (a hand-edited config,
 * an env var). The panel must say so BEFORE the commit is made - this is the
 * guard against authoring commits as the wrong account, which previously went
 * unnoticed until the graph showed a stranger's initials.
 */

const ROOT = '/Users/emmaw/code/production-pipeline';
const PROJECT = 'p-production-pipeline';
const ACCOUNT_EMAIL = 'emma.wilson@acme.test';

const statusWith = (email: string): GitStatus => ({
  repo: true,
  branch: 'main',
  detached: false,
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  files: [],
  userName: 'Emma Wilson',
  userEmail: email,
  mergeMsg: null,
});

const disconnected = {
  connected: false,
  login: null,
  name: null,
  avatarUrl: null,
  sshKey: null,
  capabilities: null,
  identity: null,
  tokenUnreadable: false,
};

const INTEGRATIONS_SNAPSHOT = {
  states: {
    github: disconnected,
    gitlab: {
      ...disconnected,
      connected: true,
      login: 'emmaw',
      name: 'Emma Wilson',
      capabilities: { git: true, pipelines: true },
      identity: { name: 'Emma Wilson', email: ACCOUNT_EMAIL },
    },
  },
  scopes: [
    {
      projectId: PROJECT,
      provider: 'gitlab',
      remoteLabel: 'gitlab.com/acme',
      remotePath: 'gitlab.com/acme/production-pipeline',
      capabilities: { git: true, pipelines: true },
    },
  ],
};

let statusEmail: string;
let gitStatus: ReturnType<typeof vi.fn>;
let repinIdentity: ReturnType<typeof vi.fn>;

beforeEach(() => {
  statusEmail = 'personal@example.test';
  gitStatus = vi.fn(async () => ({ status: statusWith(statusEmail) }));
  repinIdentity = vi.fn(async () => ({ ok: true }));
  stubApi({
    git: {
      status: gitStatus,
      watch: vi.fn(async () => ({ ok: true })),
      unwatch: vi.fn(async () => ({ ok: true })),
      onChanged: vi.fn(() => () => {}),
    },
    integrations: {
      getAll: vi.fn(async () => INTEGRATIONS_SNAPSHOT),
      onChanged: vi.fn(() => () => {}),
      repinIdentity,
    },
  });
});

function mountPanel() {
  render(
    <GitProvider cwd={ROOT} projectId={PROJECT} active changesOpen={false}>
      <ChangesCommitPanel onOpenDiff={() => {}} selected={null} />
    </GitProvider>,
  );
}

const warning = (): HTMLElement | null => screen.queryByText(/not the connected\s+account/);

describe('the commit-identity warning', () => {
  it('warns when the repo would author commits as someone else', async () => {
    mountPanel();
    await waitFor(() => expect(warning()).toBeTruthy());
    // Both sides of the mismatch are on screen: what WOULD be used…
    expect(screen.getByText('personal@example.test')).toBeTruthy();
    // …and the account identity the fix would restore.
    expect(screen.getByText(`Commit as ${ACCOUNT_EMAIL}`)).toBeTruthy();
  });

  it('stays quiet when the identity matches (case-insensitively)', async () => {
    statusEmail = ACCOUNT_EMAIL.toUpperCase();
    mountPanel();
    // The status has definitely loaded once the file lists render their empty
    // headers; the warning must still be absent.
    await waitFor(() => expect(gitStatus).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(warning()).toBeNull();
  });

  it('repins the identity and clears the warning', async () => {
    mountPanel();
    await waitFor(() => expect(warning()).toBeTruthy());

    // The fix rewrites the local config; the refreshed status then reports the
    // account email and the warning goes.
    repinIdentity.mockImplementation(async () => {
      statusEmail = ACCOUNT_EMAIL;
      return { ok: true };
    });
    await userEvent.click(screen.getByText(`Commit as ${ACCOUNT_EMAIL}`));

    expect(repinIdentity).toHaveBeenCalledWith(ROOT);
    await waitFor(() => expect(warning()).toBeNull());
  });
});

/**
 * File rows read by file name: the directory is muted, the
 * name - with its leading slash - is emphasised, root-level files show just
 * the name, deleted files are dimmed a step, and the full path stays on the
 * row tooltip. The truncation behaviour itself is CSS (see FilePath).
 */
describe('file rows', () => {
  const file = (path: string, index: string, worktree: string) => ({
    path,
    index,
    worktree,
    untracked: false,
    conflicted: false,
  });

  it('split the path into a muted directory and an emphasised name', async () => {
    statusEmail = ACCOUNT_EMAIL;
    gitStatus.mockImplementation(async () => ({
      status: {
        ...statusWith(ACCOUNT_EMAIL),
        files: [
          file('src/auth/session.ts', ' ', 'M'),
          file('README.md', 'M', ' '),
          file('src/auth/legacy-skew.ts', ' ', 'D'),
        ],
      },
    }));
    mountPanel();

    const row = await screen.findByTitle('src/auth/session.ts');
    const dir = row.querySelector('[data-part="dir"]');
    const name = row.querySelector('[data-part="name"]');
    expect(dir?.textContent).toBe('src/auth');
    expect(name?.textContent).toBe('/session.ts');
    expect(dir?.className).toContain('text-foreground-muted');
    expect(name?.className).toContain('text-foreground');
    expect(name?.className).toContain('font-semibold');

    // A root-level file is just its name - no directory, no slash.
    const root = await screen.findByTitle('README.md');
    expect(root.querySelector('[data-part="dir"]')).toBeNull();
    expect(root.querySelector('[data-part="name"]')?.textContent).toBe('README.md');

    // A deleted file keeps the split but both parts sit one step dimmer.
    const del = await screen.findByTitle('src/auth/legacy-skew.ts');
    expect(del.querySelector('[data-part="dir"]')?.className).toContain('text-foreground-subtle');
    expect(del.querySelector('[data-part="name"]')?.className).toContain('text-foreground-muted');
  });
});

/**
 * Amend and the paused operations,
 * over a stubbed context so
 * HEAD, the operation and headPushed can be set directly.
 */
describe('amend and continue', () => {
  const HEAD = 'f9c3e21a0000000000000000000000000000beef';
  const STAGED = {
    path: 'src/auth/token.service.ts',
    index: 'M',
    worktree: ' ',
    untracked: false,
    conflicted: false,
  };

  function renderPanel(over: Partial<GitStatus> = {}, spies: Partial<GitContextValue> = {}) {
    const commit = vi.fn(async () => ({ ok: true, error: null }));
    const abortMerge = vi.fn(async () => ({ ok: true, error: null }));
    const loadCommitMessage = vi.fn(async () => ({
      subject: 'fix(auth): tolerate clock skew',
      body: 'Retries the refresh once.',
    }));
    const value = {
      cwd: ROOT,
      projectId: PROJECT,
      status: { ...statusWith(ACCOUNT_EMAIL), files: [STAGED], ...over },
      log: { repo: true, commits: [], headSha: HEAD },
      busy: null,
      error: null,
      commit,
      abortMerge,
      loadCommitMessage,
      stagePaths: vi.fn(),
      unstagePaths: vi.fn(),
      refresh: vi.fn(),
      ...spies,
    } as unknown as GitContextValue;
    render(
      <GitContext.Provider value={value}>
        <ChangesCommitPanel onOpenDiff={() => {}} selected={null} />
      </GitContext.Provider>,
    );
    return {
      commit,
      abortMerge,
      loadCommitMessage,
      user: userEvent.setup({ pointerEventsCheck: 0 }),
    };
  }

  it('fills the box with HEAD’s message and amends with the staged files', async () => {
    const { commit, user } = renderPanel();
    await user.click(screen.getByRole('checkbox', { name: /^Amend last commit/ }));
    await waitFor(() =>
      expect(screen.getByPlaceholderText('Summary (required)')).toHaveValue(
        'fix(auth): tolerate clock skew',
      ),
    );
    // The body rides along, so an amend does not silently drop it.
    expect(screen.getByPlaceholderText('Description')).toHaveValue('Retries the refresh once.');
    await user.click(screen.getByRole('button', { name: 'Amend f9c3e21 with 1 file' }));
    expect(commit).toHaveBeenCalledWith(
      'fix(auth): tolerate clock skew',
      'Retries the refresh once.',
      { amend: true },
    );
  });

  it('drops a prefill that arrives after the tick was taken back', async () => {
    let answer!: (v: { subject: string; body: string }) => void;
    const loadCommitMessage = vi.fn(
      () => new Promise<{ subject: string; body: string }>((r) => (answer = r)),
    );
    const { user } = renderPanel({}, { loadCommitMessage } as never);
    const tick = screen.getByRole('checkbox', { name: /^Amend last commit/ });
    await user.click(tick);
    await user.click(tick);
    await act(async () => answer({ subject: 'stale', body: 'stale body' }));
    expect(screen.getByPlaceholderText('Summary (required)')).toHaveValue('');
    expect(screen.getByPlaceholderText('Description')).toHaveValue('');
  });

  it('never overwrites a message the user already typed', async () => {
    const { loadCommitMessage, user } = renderPanel();
    fireEvent.change(screen.getByPlaceholderText('Summary (required)'), {
      target: { value: 'my own words' },
    });
    expect(screen.getByPlaceholderText('Summary (required)')).toHaveValue('my own words');
    await user.click(screen.getByRole('checkbox', { name: /^Amend last commit/ }));
    expect(loadCommitMessage).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('Summary (required)')).toHaveValue('my own words');
  });

  it('amends only the message when nothing is staged', async () => {
    const { user } = renderPanel({ files: [] });
    await user.click(screen.getByRole('checkbox', { name: /^Amend last commit/ }));
    expect(
      await screen.findByRole('button', { name: 'Amend message of f9c3e21' }),
    ).not.toBeDisabled();
  });

  it('warns that a pushed HEAD will need a force push', async () => {
    const { user } = renderPanel({ headPushed: true });
    expect(screen.queryByRole('note')).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /^Amend last commit/ }));
    expect((await screen.findByRole('note')).textContent).toContain(
      'f9c3e21 is on origin/main. After amending, the next push has to force.',
    );
  });

  it('continues a paused cherry-pick instead of offering amend, and aborts after a confirm', async () => {
    const { commit, abortMerge, user } = renderPanel({
      operation: 'cherry-pick',
      mergeMsg: 'feat(queue): retry failed jobs with backoff',
    });
    expect(screen.queryByRole('checkbox', { name: /^Amend last commit/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue cherry-pick' }));
    expect(commit).toHaveBeenCalledWith('feat(queue): retry failed jobs with backoff', '', {
      amend: false,
    });
    await user.click(screen.getByRole('button', { name: 'Abort' }));
    const confirm = await screen.findByRole('button', { name: 'Abort cherry-pick' });
    expect(abortMerge).not.toHaveBeenCalled();
    await user.click(confirm);
    await waitFor(() => expect(abortMerge).toHaveBeenCalled());
  });
});

describe('commit message drafts', () => {
  const STAGED = {
    path: 'src/export.ts',
    index: 'A',
    worktree: ' ',
    untracked: false,
    conflicted: false,
  };
  // Typed text is remembered per checkout: a root of its own per test.
  let n = 0;
  let root: string;
  let draftCommit: ReturnType<typeof vi.fn>;
  let draftCancel: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    const { resetCommitDraftsForTests } = await import('./ship-drafts');
    resetCommitDraftsForTests();
    root = `/Users/emmaw/code/draft-${++n}`;
    draftCommit = vi.fn(async () => ({
      summary: 'Add the export dialog',
      description: 'Exports go to one file.',
      model: 'haiku',
    }));
    draftCancel = vi.fn(async () => ({ ok: true }));
    stubApi({
      integrations: {
        getAll: vi.fn(async () => INTEGRATIONS_SNAPSHOT),
        onChanged: vi.fn(() => () => {}),
      },
      ship: { draftCommit, draftCancel },
    });
  });

  async function renderPanel(files = [STAGED], busy: string | null = null) {
    const { ReviewScopeContext } = await import('@renderer/lib/review/review-scope');
    const layout = {
      tabs: {
        t1: { id: 't1', kind: 'terminal', ptyId: 'tab:extra', title: 'zsh' },
        t0: { id: 't0', kind: 'conversation', ptyId: 'conversation:s1', title: 'Claude Code' },
      },
    };
    const value = {
      cwd: root,
      projectId: PROJECT,
      status: { ...statusWith(ACCOUNT_EMAIL), files },
      log: { repo: true, commits: [], headSha: 'f9c3e21a0000000000000000000000000000beef' },
      busy,
      error: null,
      commit: vi.fn(),
      loadCommitMessage: vi.fn(async () => ({ subject: null, body: null })),
      stagePaths: vi.fn(),
      unstagePaths: vi.fn(),
      refresh: vi.fn(),
    } as unknown as GitContextValue;
    render(
      <ReviewScopeContext.Provider
        value={{
          sessionId: 's1',
          agentCwd: root,
          getLayout: () => layout as never,
        }}
      >
        <GitContext.Provider value={value}>
          <ChangesCommitPanel onOpenDiff={() => {}} selected={null} />
        </GitContext.Provider>
      </ReviewScopeContext.Provider>,
    );
    return userEvent.setup({ pointerEventsCheck: 0 });
  }

  const summaryBox = (): HTMLInputElement =>
    screen.getByPlaceholderText('Summary (required)') as HTMLInputElement;
  const descriptionBox = (): HTMLTextAreaElement =>
    screen.getByPlaceholderText('Description') as HTMLTextAreaElement;

  it('fills an empty box with the draft, asking under the session agent login', async () => {
    const user = await renderPanel();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await waitFor(() => expect(summaryBox().value).toBe('Add the export dialog'));
    expect(descriptionBox().value).toBe('Exports go to one file.');
    // The conversation tab first: its agent's login is the one to borrow.
    expect(draftCommit).toHaveBeenCalledWith({
      root,
      amend: false,
      ptyIds: ['conversation:s1', 'tab:extra'],
      model: undefined,
    });
  });

  it('never overwrites typed text - the draft waits as "Use draft"', async () => {
    let answer!: (v: unknown) => void;
    draftCommit.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const user = await renderPanel();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    expect(await screen.findByText('Drafting…')).toBeTruthy();
    await user.click(summaryBox());
    await user.paste('My own words');
    await act(async () =>
      answer({ summary: 'Add the export dialog', description: '', model: 'haiku' }),
    );
    expect(summaryBox().value).toBe('My own words');
    await user.click(await screen.findByRole('button', { name: 'Use draft' }));
    expect(summaryBox().value).toBe('Add the export dialog');
  });

  it('cancels a running draft, and its late answer never lands', async () => {
    let answer!: (v: unknown) => void;
    draftCommit.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const user = await renderPanel();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(draftCancel).toHaveBeenCalledWith(root);
    await act(async () =>
      answer({ summary: 'Add the export dialog', description: '', model: 'haiku' }),
    );
    expect(summaryBox().value).toBe('');
    expect(screen.getByRole('button', { name: 'Draft' })).toBeTruthy();
  });

  it('shows a refusal as one line until it is dismissed', async () => {
    draftCommit.mockResolvedValueOnce({ error: 'Claude Code is not signed in.', code: 'EAUTH' });
    const user = await renderPanel();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Claude Code is not signed in.',
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(summaryBox().value).toBe('');
  });

  it('says before a click when Claude Code is not installed, and never runs', async () => {
    stubApi({
      integrations: {
        getAll: vi.fn(async () => INTEGRATIONS_SNAPSHOT),
        onChanged: vi.fn(() => () => {}),
      },
      ship: {
        draftCommit,
        draftCancel,
        draftStatus: vi.fn(async () => ({ available: false, reason: 'not-installed' })),
      },
    });
    const user = await renderPanel();
    const button = screen.getByRole('button', { name: 'Draft' });
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));
    expect(button.getAttribute('title')).toContain('Drafts need Claude Code');
    await user.click(button);
    expect((await screen.findByRole('alert')).textContent).toContain('Drafts need Claude Code');
    expect(draftCommit).not.toHaveBeenCalled();
  });

  it('is off with nothing staged', async () => {
    await renderPanel([]);
    expect(screen.getByRole('button', { name: 'Draft' })).toBeDisabled();
  });

  it('is off while a git action runs', async () => {
    await renderPanel([STAGED], 'push');
    expect(screen.getByRole('button', { name: 'Draft' })).toBeDisabled();
  });
});
