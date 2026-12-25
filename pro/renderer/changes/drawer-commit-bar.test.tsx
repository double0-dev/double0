import { act, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitFileStatus, GitStatus } from '@renderer/lib/git/types';
import { ReviewScopeContext } from '@renderer/lib/review/review-scope';
import { stubApi } from '@renderer/test-support';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import { DrawerCommitBar } from './drawer-commit-bar';
import { resetCommitDraftsForTests, splitCommitMessage } from './ship-drafts';

/**
 * The session drawer's commit box: it has no staging, so it commits every
 * change it lists (a rename's old path included), and "Stage, commit & push" pushes
 * - publishing a branch with no upstream to the repository's remote, since
 * the first-push prompt lives in the Changes graph, not here.
 */

const FILES: GitFileStatus[] = [
  { path: 'src/export.ts', index: '?', worktree: '?', untracked: true, conflicted: false },
  {
    path: 'src/app.ts',
    origPath: 'src/main.ts',
    index: 'R',
    worktree: ' ',
    untracked: false,
    conflicted: false,
  },
];

let n = 0;
let root: string;
let draftCommit: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetCommitDraftsForTests();
  // The message is remembered per checkout: a root of its own per test.
  root = `/Users/emmaw/code/production-pipeline/.worktree/s${++n}`;
  draftCommit = vi.fn(async () => ({
    summary: 'Add the export dialog',
    description: 'Exports go to one file.',
    model: 'haiku',
  }));
  stubApi({ ship: { draftCommit, draftCancel: vi.fn(async () => ({ ok: true })) } });
});

function renderBar(
  over: { status?: Partial<GitStatus>; files?: GitFileStatus[] } = {},
  spies: Partial<GitContextValue> = {},
) {
  const ok = { ok: true, error: null };
  const git = {
    stagePaths: vi.fn(async () => ok),
    commit: vi.fn(async () => ok),
    push: vi.fn(async () => ok),
    confirmPushUpstream: vi.fn(async () => ok),
    ...spies,
  };
  const value = {
    cwd: root,
    status: {
      repo: true,
      branch: 'export-dialog',
      upstream: 'origin/export-dialog',
      files: over.files ?? FILES,
      ...over.status,
    },
    busy: null,
    tagRemote: 'origin',
    resolvePushRemote: async () => 'origin',
    ...git,
  } as unknown as GitContextValue;
  const layout = {
    tabs: {
      t0: { id: 't0', kind: 'conversation', ptyId: 'conversation:s1', title: 'Claude Code' },
    },
  };
  render(
    <ReviewScopeContext.Provider
      value={{ sessionId: 's1', agentCwd: root, getLayout: () => layout as never }}
    >
      <GitContext.Provider value={value}>
        <DrawerCommitBar files={over.files ?? FILES} />
      </GitContext.Provider>
    </ReviewScopeContext.Provider>,
  );
  return { ...git, user: userEvent.setup({ pointerEventsCheck: 0 }) };
}

const box = (): HTMLTextAreaElement =>
  screen.getByRole('textbox', { name: 'Commit message' }) as HTMLTextAreaElement;

async function typeMessage(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  await user.click(box());
  await user.paste(text);
}

describe('splitCommitMessage', () => {
  it('reads the first line as the summary and the rest as the description', () => {
    expect(splitCommitMessage('Add it\n\nBecause.\r\nMore.')).toEqual({
      summary: 'Add it',
      description: 'Because.\nMore.',
    });
    expect(splitCommitMessage('  Add it  ')).toEqual({ summary: 'Add it', description: '' });
  });
});

describe('DrawerCommitBar', () => {
  it('stages every listed change, a rename old path included, then commits', async () => {
    const { stagePaths, commit, push, user } = renderBar();
    await typeMessage(user, 'Add the export dialog\n\nExports go to one file.');
    await user.click(screen.getByRole('button', { name: /^Stage & commit/ }));
    await waitFor(() => expect(commit).toHaveBeenCalled());
    expect(stagePaths).toHaveBeenCalledWith(['src/export.ts', 'src/app.ts', 'src/main.ts']);
    expect(commit).toHaveBeenCalledWith('Add the export dialog', 'Exports go to one file.');
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(box().value).toBe(''));
  });

  it('pushes after the commit when the branch has an upstream', async () => {
    const { commit, push, confirmPushUpstream, user } = renderBar();
    await typeMessage(user, 'Add the export dialog');
    await user.click(screen.getByRole('button', { name: /Stage, commit & push/ }));
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(vi.mocked(commit).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(push).mock.invocationCallOrder[0],
    );
    expect(confirmPushUpstream).not.toHaveBeenCalled();
  });

  it("publishes a branch with no upstream to the repository's remote", async () => {
    const { push, confirmPushUpstream, user } = renderBar({ status: { upstream: null } });
    await typeMessage(user, 'Add the export dialog');
    await user.click(screen.getByRole('button', { name: /Stage, commit & push/ }));
    await waitFor(() =>
      expect(confirmPushUpstream).toHaveBeenCalledWith('origin', 'export-dialog'),
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('publishes with the Changes tool closed, when no remote is known yet', async () => {
    // Refs load only while Changes is open: the drawer read no remote and
    // said "no remote to push to" for a repo with origin (found filming, 2026-11-23).
    const resolvePushRemote = vi.fn(async () => 'origin');
    const { confirmPushUpstream, user } = renderBar({ status: { upstream: null } }, {
      tagRemote: null,
      resolvePushRemote,
    } as unknown as Partial<GitContextValue>);
    await typeMessage(user, 'Add the export dialog');
    await user.click(screen.getByRole('button', { name: /Stage, commit & push/ }));
    await waitFor(() =>
      expect(confirmPushUpstream).toHaveBeenCalledWith('origin', 'export-dialog'),
    );
    expect(resolvePushRemote).toHaveBeenCalled();
  });

  it('never pushes when the commit failed, and says why', async () => {
    const { push, user } = renderBar(
      {},
      { commit: vi.fn(async () => ({ ok: false, error: 'pre-commit hook failed' })) },
    );
    await typeMessage(user, 'Add the export dialog');
    await user.click(screen.getByRole('button', { name: /Stage, commit & push/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('pre-commit hook failed');
    expect(push).not.toHaveBeenCalled();
    // The message stays for another try.
    expect(box().value).toBe('Add the export dialog');
  });

  it('says the commit landed when only the push failed', async () => {
    const { user } = renderBar(
      {},
      {
        push: vi.fn(async () => ({
          ok: false,
          error: 'origin has commits export-dialog does not have',
        })),
      },
    );
    await typeMessage(user, 'Add the export dialog');
    await user.click(screen.getByRole('button', { name: /Stage, commit & push/ }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Committed, but the push failed: origin has commits',
    );
  });

  it('drafts from every change and fills the empty box', async () => {
    const { user } = renderBar();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await waitFor(() =>
      expect(box().value).toBe('Add the export dialog\n\nExports go to one file.'),
    );
    expect(draftCommit).toHaveBeenCalledWith(
      expect.objectContaining({ root, all: true, ptyIds: ['conversation:s1'] }),
    );
  });

  it('keeps typed text and offers the draft beside it', async () => {
    let answer!: (v: unknown) => void;
    draftCommit.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const { user } = renderBar();
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await typeMessage(user, 'My own words');
    await act(async () =>
      answer({ summary: 'Add the export dialog', description: '', model: 'haiku' }),
    );
    expect(box().value).toBe('My own words');
    await user.click(await screen.findByRole('button', { name: 'Use draft' }));
    expect(box().value).toBe('Add the export dialog');
  });

  it('is off without a message, with conflicts, and push is off when not on a branch', async () => {
    const { user } = renderBar({ status: { branch: null } });
    expect(screen.getByRole('button', { name: /^Stage & commit/ })).toBeDisabled();
    await typeMessage(user, 'Add the export dialog');
    expect(screen.getByRole('button', { name: /^Stage & commit/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Stage, commit & push/ })).toBeDisabled();
  });

  it('refuses to commit over unresolved conflicts', async () => {
    const { user } = renderBar({ files: [{ ...FILES[0], conflicted: true }] });
    await typeMessage(user, 'Add the export dialog');
    expect(screen.getByRole('button', { name: /^Stage & commit/ })).toBeDisabled();
    expect(screen.getByText(/Resolve the conflicts in Changes/)).toBeTruthy();
  });

  it('opens the create dialog from the offer once nothing is left to commit', async () => {
    // Create puts the offer away; the clean drawer used to mount the bar only
    // while an offer stood, so the dialog Create opened went with it (found
    // filming the ship flow).
    stubApi({
      mergeRequests: {
        branches: vi.fn(async () => ({
          branches: ['main'],
          defaultBranch: 'main',
          template: null,
        })),
      },
      ship: { draftStatus: vi.fn(async () => ({ available: true })) },
    });
    function Offer() {
      const [offer, setOffer] = useState<string | null>('export-dialog');
      const mrs = {
        offer,
        dismissOffer: () => setOffer(null),
        merged: null,
        context: { provider: 'github', defaultBranch: 'main' },
      } as unknown as MergeRequestsValue;
      return (
        <MergeRequestsContextValue.Provider value={mrs}>
          <DrawerCommitBar files={[]} />
        </MergeRequestsContextValue.Provider>
      );
    }
    const value = {
      cwd: root,
      status: { repo: true, branch: 'export-dialog', upstream: 'origin/export-dialog', files: [] },
      busy: null,
      tagRemote: 'origin',
      resolvePushRemote: async () => 'origin',
    } as unknown as GitContextValue;
    render(
      <GitContext.Provider value={value}>
        <Offer />
      </GitContext.Provider>,
    );
    await userEvent
      .setup({ pointerEventsCheck: 0 })
      .click(screen.getByRole('button', { name: 'Create' }));
    expect(
      ((await screen.findByRole('combobox', { name: 'Source branch' })) as HTMLSelectElement).value,
    ).toBe('export-dialog');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
