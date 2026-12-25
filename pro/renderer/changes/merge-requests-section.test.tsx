import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitContextValue } from './git-context';
import { useMergeRequests } from './merge-requests-context';
import type { MergeRequest, MergeRequestsContext } from './merge-requests-view';
import type { GitRefs } from '@renderer/lib/git/types';
import { registerSettingsOpener } from '@renderer/lib/settings/open-settings';
import { stubApi } from '@renderer/test-support';
import { MergeRequestPanel } from './merge-request-panel';
import { MergeRequestsProvider } from './merge-requests-provider';
import { MergeRequestsSection } from './merge-requests-section';

/**
 * The dock's MERGE REQUESTS section over the real provider (design:
 * `Screen/…Changes · Merge Requests`, `Label/Changes · Merge requests &
 * tasks`): what it asks main and when, the open list with its authors, a
 * row click opening the panel and revealing the branch, and the panel's
 * Check out.
 */

const ROOT = '/Users/emmaw/code/production-pipeline';

const CONTEXT: MergeRequestsContext = {
  provider: 'gitlab',
  available: true,
  reason: null,
  login: 'emmaw',
  webBase: 'https://gitlab.com',
  projectRef: 'acme/production-pipeline',
  defaultBranch: 'main',
};

const mr = (over: Partial<MergeRequest>): MergeRequest => ({
  number: 241,
  title: 'fix(auth): tolerate clock skew',
  draft: false,
  url: 'https://gitlab.com/acme/production-pipeline/-/merge_requests/241',
  sourceBranch: 'fix-auth-tokens',
  targetBranch: 'main',
  fromFork: false,
  author: { login: 'emmaw', name: 'Emma Wilson' },
  createdAt: '2026-09-24T10:00:00Z',
  description: 'Retries the refresh once.',
  reviewers: [{ login: 'jcarter', name: 'James Carter', state: 'approved', avatarUrl: null }],
  approvals: { given: 1, required: 2 },
  review: null,
  pipeline: { state: 'passed', label: '#24816' },
  stats: { commits: 2, files: 7, additions: 84, deletions: 21 },
  ...over,
});

const MINE = mr({});
const DRAFT = mr({
  number: 244,
  title: 'feat: rate limiting on the API',
  draft: true,
  sourceBranch: 'feat/rate-limiting',
  pipeline: { state: 'running', label: null },
});
const FOR_ME = mr({
  number: 236,
  title: 'fix(worker): handle SIGTERM drain',
  sourceBranch: 'fix-worker-drain',
  author: { login: 'swhitfield', name: 'Sam Whitfield' },
  reviewers: [{ login: 'emmaw', name: 'Emma Wilson', state: 'waiting', avatarUrl: null }],
});

const REFS: GitRefs = {
  repo: true,
  branches: [
    { name: 'main', current: true, upstream: 'origin/main', ahead: 0, behind: 0, gone: false },
    { name: 'fix-auth-tokens', current: false, upstream: null, ahead: 0, behind: 0, gone: false },
  ],
  remotes: [{ name: 'origin', branches: ['main', 'fix-auth-tokens'] }],
  worktrees: [],
  stashes: [],
  tags: [],
  fetchedAt: null,
};

let list: ReturnType<typeof vi.fn>;
let git: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  localStorage.clear();
  list = vi.fn(async () => ({ context: CONTEXT, items: [MINE, DRAFT, FOR_ME] }));
  stubApi({ mergeRequests: { list } });
  git = {
    revealCommit: vi.fn(async () => {}),
    fetchRemote: vi.fn(async () => ({ ok: true, error: null })),
    checkout: vi.fn(async () => ({ ok: true, error: null })),
    createBranch: vi.fn(async () => ({ ok: true, error: null })),
    loadMergeBase: vi.fn(async () => ({ head: 'h'.repeat(40), base: 'b'.repeat(40) })),
    loadCommitFiles: vi.fn(async () => ({
      files: [
        { path: 'src/auth/auth.ts', letter: 'M' },
        { path: 'src/auth/clock-skew.ts', letter: 'A' },
      ],
    })),
  };
  openFile.mockClear();
});

const openFile = vi.fn();

// The provider answers through promises (main's list, a fetch before a
// reveal): unmount, then let React finish what they queued while this file's
// window still exists - otherwise React's scheduler runs it after the
// environment is torn down and fails whichever file the worker runs next
// ("window is not defined").
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

/** Shows the MR panel next to the section, as ChangesView does. */
function Panel() {
  const mrs = useMergeRequests();
  return mrs?.selected ? (
    <MergeRequestPanel
      mr={mrs.selected}
      context={mrs.context}
      onClose={() => mrs.select(null)}
      onOpenFile={openFile}
    />
  ) : null;
}

function mount({ changesOpen = true }: { changesOpen?: boolean } = {}) {
  const value = {
    cwd: ROOT,
    status: { repo: true, branch: 'main', detached: false, files: [], upstream: 'origin/main' },
    refs: REFS,
    busy: null,
    ...git,
  } as unknown as GitContextValue;
  render(
    <GitContext.Provider value={value}>
      <MergeRequestsProvider active changesOpen={changesOpen}>
        <MergeRequestsSection open onToggle={() => {}} query="" />
        <Panel />
      </MergeRequestsProvider>
    </GitContext.Provider>,
  );
  return userEvent.setup({ pointerEventsCheck: 0 });
}

describe('the merge requests section', () => {
  it('asks main only while the Changes tool is open', async () => {
    mount({ changesOpen: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(list).not.toHaveBeenCalled();
  });

  it('lists every open merge request with its draft, pipeline and author', async () => {
    mount();
    expect(await screen.findByText('fix(auth): tolerate clock skew')).toBeTruthy();
    expect(list).toHaveBeenCalledWith(ROOT, { fresh: false });
    expect(screen.getByText('MERGE REQUESTS')).toBeTruthy();
    // No Mine / To review split: someone else's MR is listed beside mine,
    // and the header counts all of them.
    expect(screen.getByText('fix(worker): handle SIGTERM drain')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByText('Draft')).toBeTruthy();
    expect(screen.getAllByLabelText('Pipeline passed')).toHaveLength(2);
    expect(screen.getByLabelText('Pipeline running')).toBeTruthy();
    expect(screen.getByTitle('Sam Whitfield')).toBeTruthy();
  });

  it('says where to connect when no account can list them', async () => {
    list.mockResolvedValue({ context: { ...CONTEXT, available: false, reason: 'not-connected' } });
    mount();
    expect(
      await screen.findByText(
        'Connect GitLab in Settings › Integrations to list merge requests here.',
      ),
    ).toBeTruthy();
    // The link goes where the account is connected.
    const opened = vi.fn();
    const off = registerSettingsOpener(opened);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open Integrations' }));
    expect(opened).toHaveBeenCalledWith('integrations');
    off();
  });

  it('opens the panel on a row and reveals the local branch in the graph', async () => {
    const user = mount();
    await user.click(await screen.findByText('fix(auth): tolerate clock skew'));
    expect(git.revealCommit).toHaveBeenCalledWith('fix-auth-tokens');
    const panel = screen.getByText('MERGE REQUEST').closest('div')!.parentElement!.parentElement!;
    expect(within(panel).getByText('#24816 passed')).toBeTruthy();
    expect(within(panel).getByText('1 / 2')).toBeTruthy();
    expect(within(panel).getByText('2 commits · 7 files')).toBeTruthy();
    // Not checked out here: the panel offers it, switching to the local branch.
    await user.click(within(panel).getByRole('button', { name: 'Check out fix-auth-tokens' }));
    expect(git.checkout).toHaveBeenCalledWith('fix-auth-tokens');
  });

  it('fetches a branch this clone has never seen before creating it', async () => {
    const user = mount();
    await user.click(await screen.findByText('fix(worker): handle SIGTERM drain'));
    // Neither local nor tracked: the reveal waits for a fetch.
    await waitFor(() => expect(git.fetchRemote).toHaveBeenCalled());
    await waitFor(() => expect(git.revealCommit).toHaveBeenCalledWith('origin/fix-worker-drain'));
    await user.click(screen.getByRole('button', { name: 'Check out fix-worker-drain' }));
    await waitFor(() =>
      expect(git.createBranch).toHaveBeenCalledWith(
        'fix-worker-drain',
        true,
        'origin/fix-worker-drain',
      ),
    );
  });

  it('offers a fork only on the provider - no reveal, no fetch, no check out', async () => {
    const FORK = mr({
      number: 250,
      title: 'docs: fix a typo',
      sourceBranch: 'patch-1',
      fromFork: true,
    });
    list.mockResolvedValue({ context: CONTEXT, items: [FORK] });
    const user = mount();
    await user.click(await screen.findByText('docs: fix a typo'));
    expect(git.revealCommit).not.toHaveBeenCalled();
    expect(git.fetchRemote).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Check out/ })).toBeNull();
    expect(screen.getByText(/From a fork - patch-1 is not on this repository/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Open on GitLab' }).length).toBeGreaterThan(0);
  });

  it("lists the merge request's own files and opens one's diff", async () => {
    const user = mount();
    await user.click(await screen.findByText('fix(auth): tolerate clock skew'));
    // The remote's copies are compared, not a local branch that may lag.
    await waitFor(() =>
      expect(git.loadMergeBase).toHaveBeenCalledWith('origin/main', 'origin/fix-auth-tokens'),
    );
    expect(git.loadCommitFiles).toHaveBeenCalledWith('h'.repeat(40), 'b'.repeat(40));
    await user.click(await screen.findByTitle('src/auth/clock-skew.ts'));
    expect(openFile).toHaveBeenCalledWith(
      { path: 'src/auth/clock-skew.ts', letter: 'A' },
      { head: 'h'.repeat(40), base: 'b'.repeat(40) },
    );
  });

  it('offers Fetch while the branch is not on this clone', async () => {
    const user = mount();
    await user.click(await screen.findByText('fix(worker): handle SIGTERM drain'));
    expect(
      await screen.findByText(
        'fix-worker-drain is not on this clone yet - fetch to list its files.',
      ),
    ).toBeTruthy();
    expect(git.loadMergeBase).not.toHaveBeenCalled();
  });

  it("shows a reviewer's avatar, and initials when there is none", async () => {
    list.mockResolvedValue({
      context: CONTEXT,
      items: [
        mr({
          reviewers: [
            {
              login: 'jcarter',
              name: 'James Carter',
              state: 'approved',
              avatarUrl: 'https://gitlab.com/a.png',
            },
            { login: 'swhitfield', name: 'Sam Whitfield', state: 'waiting', avatarUrl: null },
          ],
        }),
      ],
    });
    const user = mount();
    await user.click(await screen.findByText('fix(auth): tolerate clock skew'));
    const img = document.querySelector('img[src="https://gitlab.com/a.png"]');
    expect(img).not.toBeNull();
    expect(screen.getByText('SW')).toBeTruthy();
  });
});
