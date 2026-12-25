import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import { MergeBar } from './merge-bar';
import type { MergeRequest, MergeRequestsContext } from './merge-requests-view';

/**
 * The request panel's merge bar: the one action that fits what the provider
 * says - merge (after a confirm, at the head shown), merge when checks pass,
 * cancel it, or mark a draft ready - and the provider's reasons when nothing
 * fits. A head that moved since is shown again, never merged unseen.
 */

const ROOT = '/Users/emmaw/code/web-dashboard';
const SHA = 'a'.repeat(40);
const MR = {
  number: 12,
  title: 'Add the export dialog',
  sourceBranch: 'export-dialog',
  targetBranch: 'main',
} as MergeRequest;
const CONTEXT = { provider: 'github', available: true } as MergeRequestsContext;
const READY = {
  headSha: SHA,
  draft: false,
  mergeable: true,
  pending: false,
  blockers: [] as string[],
  methods: ['squash', 'merge'],
  autoMerge: { available: false, enabled: false },
  deleteBranch: { offered: true, checked: false },
  rebaseable: false,
};

let detail: ReturnType<typeof vi.fn>;
let merge: ReturnType<typeof vi.fn>;
let markReady: ReturnType<typeof vi.fn>;
let cancelAutoMerge: ReturnType<typeof vi.fn>;
let rebase: ReturnType<typeof vi.fn>;

// Loads answer through promises: let the last one land before the
// environment goes, or React's scheduler fails another file (.claude/CLAUDE.md).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

beforeEach(() => {
  detail = vi.fn(async () => READY);
  merge = vi.fn(async () => ({ merged: true }));
  markReady = vi.fn(async () => ({ ok: true }));
  cancelAutoMerge = vi.fn(async () => ({ ok: true }));
  rebase = vi.fn(async () => ({ ok: true }));
  stubApi({ mergeRequests: { detail, merge, markReady, cancelAutoMerge, rebase } });
});

function renderBar() {
  const refresh = vi.fn();
  const fetchRemote = vi.fn(async () => ({ ok: true, error: null }));
  render(
    <GitContext.Provider
      value={{ cwd: ROOT, busy: null, fetchRemote } as unknown as GitContextValue}
    >
      <MergeRequestsContextValue.Provider value={{ refresh } as unknown as MergeRequestsValue}>
        <MergeBar mr={MR} context={CONTEXT} />
      </MergeRequestsContextValue.Provider>
    </GitContext.Provider>,
  );
  return { refresh, fetchRemote, user: userEvent.setup({ pointerEventsCheck: 0 }) };
}

/** Confirm in the imperative dialog (it mounts its own root - query off document). */
async function confirm(user: ReturnType<typeof userEvent.setup>, label: string): Promise<void> {
  const buttons = await screen.findAllByRole('button', { name: label });
  await user.click(buttons[buttons.length - 1]);
}

describe('MergeBar', () => {
  it('merges after a confirm, with the chosen method, at the head it showed', async () => {
    const { refresh, fetchRemote, user } = renderBar();
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Merge method' }),
      'merge',
    );
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Merge into main' }));
    expect(merge).not.toHaveBeenCalled();
    await confirm(user, 'Merge');
    await waitFor(() =>
      expect(merge).toHaveBeenCalledWith({
        root: ROOT,
        number: 12,
        method: 'merge',
        sha: SHA,
        deleteBranch: true,
        auto: false,
      }),
    );
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchRemote).toHaveBeenCalled();
  });

  it('lists the reasons and offers no merge when the provider says no', async () => {
    detail.mockResolvedValue({
      ...READY,
      mergeable: false,
      blockers: ['It has conflicts with main.'],
    });
    renderBar();
    expect(await screen.findByText('It has conflicts with main.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull();
  });

  it('offers merge-when-checks-pass for a blocked request, and cancels an armed one', async () => {
    detail.mockResolvedValue({
      ...READY,
      mergeable: false,
      blockers: ['Required reviews or checks are not satisfied yet.'],
      autoMerge: { available: true, enabled: false },
    });
    const { user } = renderBar();
    await user.click(await screen.findByRole('button', { name: 'Merge when checks pass' }));
    await confirm(user, 'Merge when checks pass');
    await waitFor(() =>
      expect(merge).toHaveBeenCalledWith(expect.objectContaining({ auto: true })),
    );
  });

  it('cancels an armed auto-merge', async () => {
    detail.mockResolvedValue({
      ...READY,
      mergeable: false,
      autoMerge: { available: true, enabled: true },
    });
    const { user } = renderBar();
    expect(await screen.findByText('Will merge when its checks pass.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel auto-merge' }));
    await waitFor(() => expect(cancelAutoMerge).toHaveBeenCalledWith(ROOT, 12));
  });

  it('marks a draft ready instead of merging', async () => {
    detail.mockResolvedValue({
      ...READY,
      draft: true,
      mergeable: false,
      blockers: ['It is a draft - mark it ready for review first.'],
    });
    const { user } = renderBar();
    await user.click(await screen.findByRole('button', { name: 'Mark ready for review' }));
    await waitFor(() => expect(markReady).toHaveBeenCalledWith(ROOT, 12));
    expect(merge).not.toHaveBeenCalled();
  });

  it('shows a moved head and reads the state again', async () => {
    merge.mockResolvedValueOnce({
      error: 'The branch moved since this was shown - look at the new commits, then merge again.',
      code: 'EMOVED',
    });
    const { user } = renderBar();
    await user.click(await screen.findByRole('button', { name: 'Merge into main' }));
    await confirm(user, 'Merge');
    expect((await screen.findByRole('alert')).textContent).toContain('The branch moved');
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
  });

  it('rebases a GitLab request that needs it, then reads the state again', async () => {
    detail.mockResolvedValue({
      ...READY,
      mergeable: false,
      blockers: ['The branch must be rebased on the target branch first.'],
      rebaseable: true,
    });
    const { user } = renderBar();
    await user.click(await screen.findByRole('button', { name: 'Rebase on main' }));
    await waitFor(() => expect(rebase).toHaveBeenCalledWith(ROOT, 12));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(merge).not.toHaveBeenCalled();
  });

  it('offers to switch away from a checked-out branch it merged', async () => {
    const noteMerged = vi.fn();
    const fetchRemote = vi.fn(async () => ({ ok: true, error: null }));
    render(
      <GitContext.Provider
        value={
          {
            cwd: ROOT,
            busy: null,
            fetchRemote,
            status: { repo: true, branch: 'export-dialog', detached: false },
          } as unknown as GitContextValue
        }
      >
        <MergeRequestsContextValue.Provider
          value={{ refresh: vi.fn(), noteMerged } as unknown as MergeRequestsValue}
        >
          <MergeBar mr={MR} context={CONTEXT} />
        </MergeRequestsContextValue.Provider>
      </GitContext.Provider>,
    );
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByRole('button', { name: 'Merge into main' }));
    await confirm(user, 'Merge');
    await waitFor(() => expect(noteMerged).toHaveBeenCalledWith('export-dialog', 'main'));
  });
});
