import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { ReviewScopeContext } from '@renderer/lib/review/review-scope';
import { GitContext, type GitContextValue } from './git-context';
import { RequestThreads } from './request-threads';
import { resetReviewsForTests } from './review-store';
import type { MergeRequest, MergeRequestsContext } from './merge-requests-view';

/**
 * The request panel's conversation: open review threads with their place and
 * hunk, replies and resolves sent to the provider, resolved threads folded
 * away, a comment box, and the open threads handed to the session's agent -
 * only while the request's branch is the one checked out here.
 */

const ROOT = '/Users/emmaw/code/web-dashboard';
const MR = { number: 12, sourceBranch: 'export-dialog', targetBranch: 'main' } as MergeRequest;
const CONTEXT = { provider: 'github', available: true } as MergeRequestsContext;
const THREADS = [
  {
    id: 'PRRT_1',
    kind: 'review',
    path: 'src/export.ts',
    line: 14,
    startLine: null,
    resolved: false,
    outdated: false,
    hunk: '@@ -10 +10 @@\n+export function exportAll() {',
    comments: [{ id: 'C1', author: 'jamesc', body: 'Handle an empty list here.', createdAt: '' }],
  },
  {
    id: 'PRRT_2',
    kind: 'review',
    path: 'src/app.ts',
    line: 3,
    startLine: null,
    resolved: true,
    outdated: false,
    hunk: null,
    comments: [{ id: 'C2', author: 'jamesc', body: 'Old nit.', createdAt: '' }],
  },
  {
    id: 'IC_1',
    kind: 'general',
    path: null,
    line: null,
    startLine: null,
    resolved: false,
    outdated: false,
    hunk: null,
    comments: [{ id: 'C3', author: 'emmaw', body: 'Looks good overall.', createdAt: '' }],
  },
];

let threads: ReturnType<typeof vi.fn>;
let writeThread: ReturnType<typeof vi.fn>;
let prompt: ReturnType<typeof vi.fn>;

// Loads answer through promises: let the last one land before the
// environment goes, or React's scheduler fails another file (.claude/CLAUDE.md).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

beforeEach(() => {
  resetReviewsForTests();
  threads = vi.fn(async () => ({ threads: THREADS }));
  writeThread = vi.fn(async () => ({ ok: true }));
  prompt = vi.fn(async () => ({ ok: true }));
  stubApi({
    mergeRequests: { threads, writeThread },
    cliChat: { prompt },
    chat: { prompt },
  });
});

function renderThreads(branch = 'export-dialog', mr: MergeRequest = MR) {
  const layout = {
    activePaneId: 'p',
    nodes: { p: { type: 'pane', activeTabId: 't0' } },
    tabs: {
      t0: {
        id: 't0',
        kind: 'conversation',
        ptyId: 'conversation:s1',
        title: 'Claude Code',
        startupCommand: 'claude',
      },
    },
  };
  const tree = (request: MergeRequest) => (
    <ReviewScopeContext.Provider
      value={{ sessionId: 's1', agentCwd: ROOT, getLayout: () => layout as never }}
    >
      <GitContext.Provider
        value={
          {
            cwd: ROOT,
            status: { repo: true, branch, detached: false },
          } as unknown as GitContextValue
        }
      >
        <RequestThreads mr={request} context={CONTEXT} />
      </GitContext.Provider>
    </ReviewScopeContext.Provider>
  );
  const view = render(tree(mr));
  return Object.assign(userEvent.setup({ pointerEventsCheck: 0 }), {
    /** The list read the request again (a poll, focus, a push). */
    reread: () => view.rerender(tree({ ...mr })),
  });
}

describe('RequestThreads', () => {
  it('shows open threads with their place and hunk, folds resolved ones away', async () => {
    const user = renderThreads();
    expect(await screen.findByText('Handle an empty list here.')).toBeTruthy();
    expect(screen.getByText('src/export.ts:14')).toBeTruthy();
    expect(screen.getByText(/export function exportAll/)).toBeTruthy();
    expect(screen.getByText('1 open')).toBeTruthy();
    expect(screen.getByText('Looks good overall.')).toBeTruthy();
    expect(screen.queryByText('Old nit.')).toBeNull();
    await user.click(screen.getByRole('button', { name: /1 resolved thread/ }));
    expect(screen.getByText('Old nit.')).toBeTruthy();
  });

  it('reads the threads again whenever the request is read again', async () => {
    // A review that landed while the panel was open stayed hidden until the
    // panel was reopened (found filming the ship flow).
    threads.mockResolvedValueOnce({ threads: [] });
    const user = renderThreads();
    await waitFor(() => expect(threads).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Handle an empty list here.')).toBeNull();
    act(() => user.reread());
    expect(await screen.findByText('Handle an empty list here.')).toBeTruthy();
    expect(threads).toHaveBeenCalledTimes(2);
  });

  it('replies in a thread and reads the conversation again', async () => {
    const user = renderThreads();
    await screen.findByText('Handle an empty list here.');
    await user.click(screen.getAllByRole('button', { name: 'Reply' })[0]);
    await user.click(screen.getByRole('textbox', { name: 'Reply' }));
    await user.paste('Fixed in the last commit.');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() =>
      expect(writeThread).toHaveBeenCalledWith(ROOT, {
        kind: 'reply',
        threadId: 'PRRT_1',
        body: 'Fixed in the last commit.',
        number: 12,
      }),
    );
    await waitFor(() => expect(threads).toHaveBeenCalledTimes(2));
  });

  it('resolves a thread and comments on the request', async () => {
    const user = renderThreads();
    await screen.findByText('Handle an empty list here.');
    await user.click(screen.getByRole('button', { name: 'Resolve' }));
    await waitFor(() =>
      expect(writeThread).toHaveBeenCalledWith(ROOT, {
        kind: 'resolve',
        threadId: 'PRRT_1',
        resolved: true,
        number: 12,
      }),
    );
    await user.click(screen.getByRole('textbox', { name: 'Add a comment' }));
    await user.paste('Ready for another look.');
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() =>
      expect(writeThread).toHaveBeenCalledWith(ROOT, {
        kind: 'comment',
        body: 'Ready for another look.',
        number: 12,
      }),
    );
  });

  it("sends the open threads to the session's agent as one prompt", async () => {
    const user = renderThreads();
    await user.click(await screen.findByRole('button', { name: 'Send open threads to agent' }));
    await waitFor(() => expect(prompt).toHaveBeenCalled());
    const text = prompt.mock.calls[0][1] as string;
    expect(text).toContain('pull request #12');
    expect(text).toContain('## src/export.ts:14');
    expect(text).toContain('jamesc wrote:\n> Handle an empty list here.');
    // Resolved and general threads are not the agent's work.
    expect(text).not.toContain('Old nit.');
    expect(text).not.toContain('Looks good overall.');
    expect((await screen.findByRole('status')).textContent).toContain('Sent 1 thread');
  });

  it('never offers the agent a request whose branch is not checked out here', async () => {
    renderThreads('main');
    await screen.findByText('Handle an empty list here.');
    expect(screen.queryByRole('button', { name: 'Send open threads to agent' })).toBeNull();
  });
});
