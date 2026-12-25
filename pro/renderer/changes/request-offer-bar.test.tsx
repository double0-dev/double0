import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsProvider } from './merge-requests-provider';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import { RequestOfferBar } from './request-offer-bar';
import { resetRequestOffersForTests } from './request-offer';

/**
 * The offer after a push: a branch the remote now has, with no open request,
 * gets "open a pull request?" - once per branch, never after every push, and
 * not for the default branch or one that already has a request. It asks the
 * provider itself: the drawer pushes with the Changes tool closed.
 */

const ROOT = '/Users/emmaw/code/web-dashboard';
const CONTEXT = {
  provider: 'github',
  available: true,
  reason: null,
  login: 'emmaw',
  webBase: 'https://github.com',
  projectRef: 'acme/web-dashboard',
  defaultBranch: 'main',
};

let list: ReturnType<typeof vi.fn>;

// Loads answer through promises: let the last one land before the
// environment goes, or React's scheduler fails another file (.claude/CLAUDE.md).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

beforeEach(() => {
  resetRequestOffersForTests();
  list = vi.fn(async () => ({ context: CONTEXT, items: [] as { sourceBranch: string }[] }));
  stubApi({
    mergeRequests: {
      list,
      branches: vi.fn(async () => ({ branches: ['main'], defaultBranch: 'main', template: null })),
    },
    ship: { draftStatus: vi.fn(async () => ({ available: true })) },
  });
});

function gitValue(busy: string | null, branch = 'export-dialog', error: string | null = null) {
  return {
    cwd: ROOT,
    status: { repo: true, branch, detached: false, upstream: `origin/${branch}`, files: [] },
    busy,
    error,
    refs: null,
    revealCommit: vi.fn(),
    fetchRemote: vi.fn(),
  } as unknown as GitContextValue;
}

/** Mount with the Changes tool CLOSED, then run a push to its end. */
function push(branch = 'export-dialog', error: string | null = null) {
  const tree = (value: GitContextValue) => (
    <GitContext.Provider value={value}>
      <MergeRequestsProvider active changesOpen={false}>
        <RequestOfferBar />
      </MergeRequestsProvider>
    </GitContext.Provider>
  );
  const view = render(tree(gitValue(null, branch)));
  view.rerender(tree(gitValue('push', branch)));
  view.rerender(tree(gitValue(null, branch, error)));
  return {
    ...view,
    again: () => {
      view.rerender(tree(gitValue('push', branch)));
      view.rerender(tree(gitValue(null, branch)));
    },
  };
}

describe('RequestOfferBar', () => {
  it('offers a pull request after a clean push of a branch that has none', async () => {
    push();
    expect((await screen.findByRole('status')).textContent).toContain(
      'export-dialog is on GitHub. Open a pull request?',
    );
    expect(list).toHaveBeenCalledWith(ROOT, { fresh: true });
  });

  it('comes once per branch, not after every push', async () => {
    const view = push();
    await screen.findByRole('status');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    view.again();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('status')).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a branch that already has a request, or the default branch', async () => {
    list.mockResolvedValueOnce({ context: CONTEXT, items: [{ sourceBranch: 'export-dialog' }] });
    push();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says nothing for the default branch or a failed push', async () => {
    push('main');
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('status')).toBeNull();
    list.mockClear();
    push('fix-auth', 'rejected');
    await new Promise((r) => setTimeout(r, 20));
    expect(list).not.toHaveBeenCalled();
  });

  it('opens the create dialog on the pushed branch', async () => {
    push();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByRole('button', { name: 'Create' }));
    expect(
      ((await screen.findByRole('combobox', { name: 'Source branch' })) as HTMLSelectElement).value,
    ).toBe('export-dialog');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('after merging the checked-out branch, switches to its target and pulls - on a clean tree only', async () => {
    const checkout = vi.fn(async () => ({ ok: true, error: null }));
    const pull = vi.fn(async () => ({ ok: true, error: null }));
    const dismissMerged = vi.fn();
    const view = (files: unknown[]) => (
      <GitContext.Provider
        value={
          {
            cwd: ROOT,
            busy: null,
            checkout,
            pull,
            status: { repo: true, files },
          } as unknown as GitContextValue
        }
      >
        <MergeRequestsContextValue.Provider
          value={
            {
              merged: { source: 'export-dialog', target: 'main' },
              dismissMerged,
              context: CONTEXT,
            } as unknown as MergeRequestsValue
          }
        >
          <RequestOfferBar />
        </MergeRequestsContextValue.Provider>
      </GitContext.Provider>
    );
    const { rerender } = render(view([{ path: 'a.ts' }]));
    expect(screen.getByRole('button', { name: 'Switch to main and pull' })).toBeDisabled();
    expect(screen.getByText('Commit or stash your changes to switch.')).toBeTruthy();
    rerender(view([]));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch to main and pull' }));
    await waitFor(() => expect(pull).toHaveBeenCalled());
    expect(checkout).toHaveBeenCalledWith('main');
    expect(checkout.mock.invocationCallOrder[0]).toBeLessThan(pull.mock.invocationCallOrder[0]);
    expect(dismissMerged).toHaveBeenCalled();
  });

  it('says where the target is checked out instead of offering a switch git refuses', async () => {
    // A worktree session's target is checked out in the project's own folder:
    // the switch failed with "'main' is already used by worktree" (found
    // filming the ship flow).
    render(
      <GitContext.Provider
        value={
          {
            cwd: `${ROOT}/.worktree/export-dialog`,
            busy: null,
            status: { repo: true, files: [] },
            refs: {
              worktrees: [
                { path: ROOT, name: 'web-dashboard', branch: 'main' },
                {
                  path: `${ROOT}/.worktree/export-dialog`,
                  name: 'export-dialog',
                  branch: 'export-dialog',
                },
              ],
            },
          } as unknown as GitContextValue
        }
      >
        <MergeRequestsContextValue.Provider
          value={
            {
              merged: { source: 'export-dialog', target: 'main' },
              dismissMerged: vi.fn(),
              context: CONTEXT,
            } as unknown as MergeRequestsValue
          }
        >
          <RequestOfferBar />
        </MergeRequestsContextValue.Provider>
      </GitContext.Provider>,
    );
    expect(screen.getByRole('status').textContent).toContain(
      'export-dialog was merged into main, checked out in web-dashboard.',
    );
    expect(screen.queryByRole('button', { name: 'Switch to main and pull' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  });
});
