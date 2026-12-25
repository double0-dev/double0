import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ChangesCommitDetail } from './changes-commit-detail';
import { GitContext, type GitContextValue } from './git-context';
import type { GitCommit, GitRewordInfo } from '@renderer/lib/git/types';

/**
 * The commit detail panel's meta block: the author line carries the email so
 * same-named committers stay distinguishable, and a commit that already exists
 * on the remote is marked "Pushed to origin" (the signal that undoing it means
 * rewriting published history).
 */

const COMMIT: GitCommit = {
  sha: 'a1c0ffee0000000000000000000000000000beef',
  subject: 'Add the pipeline view',
  author: 'Emma Wilson',
  email: 'emmaw@example.com',
  time: 1754042400,
  parents: [],
  refs: [],
};

const REWORDABLE: GitRewordInfo = {
  eligible: true,
  reason: null,
  isHead: true,
  onRemote: false,
};

function renderDetail(commit: GitCommit, info: GitRewordInfo | null, headSha: string = commit.sha) {
  const loadRewordInfo = vi.fn(async () => (info ? { info } : {}));
  const git = {
    cwd: '/Users/emmaw/code/production-pipeline',
    log: { repo: true, commits: [commit], headSha },
    busy: null,
    loadCommitFiles: vi.fn(async () => ({ files: [] })),
    loadRewordInfo,
  } as unknown as GitContextValue;
  const view = render(
    <GitContext.Provider value={git}>
      <ChangesCommitDetail
        commit={commit}
        activePath={null}
        onOpenFile={() => {}}
        onClose={() => {}}
      />
    </GitContext.Provider>,
  );
  return { loadRewordInfo, view };
}

describe('ChangesCommitDetail meta block', () => {
  it("shows the author's email next to the name", () => {
    renderDetail(COMMIT, REWORDABLE);
    expect(screen.getByText('Emma Wilson (emmaw@example.com)')).toBeInTheDocument();
  });

  it('shows just the name when the commit has no email', () => {
    renderDetail({ ...COMMIT, email: '' }, REWORDABLE);
    expect(screen.getByText('Emma Wilson')).toBeInTheDocument();
    expect(screen.queryByText(/\(/)).not.toBeInTheDocument();
  });

  it('marks a commit that exists on the remote as pushed', async () => {
    const { loadRewordInfo } = renderDetail(COMMIT, { ...REWORDABLE, onRemote: true });
    expect(loadRewordInfo).toHaveBeenCalledWith(COMMIT.sha);
    expect(await screen.findByText('Pushed to origin')).toBeInTheDocument();
  });

  it('shows no pushed marker for a commit that is only local', async () => {
    const { loadRewordInfo } = renderDetail(COMMIT, REWORDABLE);
    // Settle the async probe first - asserting absence before it resolves
    // would pass even against a broken implementation.
    await waitFor(() => expect(loadRewordInfo).toHaveReturnedTimes(1));
    expect(screen.queryByText('Pushed to origin')).not.toBeInTheDocument();
  });
});

/**
 * The commit's file list reads by file name like the commit panel: directory
 * muted, "/name" emphasised, deleted files dimmed; the tooltip keeps the full
 * path (and the rename arrow).
 */
describe('ChangesCommitDetail file rows', () => {
  it('split each path into a muted directory and an emphasised name', async () => {
    const git = {
      log: { repo: true, commits: [COMMIT], headSha: COMMIT.sha },
      busy: null,
      loadCommitFiles: vi.fn(async () => ({
        files: [
          { path: 'src/auth/token.service.ts', letter: 'M' },
          { path: 'docs/auth-refresh.md', letter: 'A' },
          { path: 'src/auth/time-drift.ts', letter: 'D' },
        ],
      })),
      loadRewordInfo: vi.fn(async () => ({})),
    } as unknown as GitContextValue;
    render(
      <GitContext.Provider value={git}>
        <ChangesCommitDetail
          commit={COMMIT}
          activePath={null}
          onOpenFile={() => {}}
          onClose={() => {}}
        />
      </GitContext.Provider>,
    );

    const row = await screen.findByTitle('src/auth/token.service.ts');
    expect(row.querySelector('[data-part="dir"]')?.textContent).toBe('src/auth');
    expect(row.querySelector('[data-part="name"]')?.textContent).toBe('/token.service.ts');
    expect(row.querySelector('[data-part="name"]')?.className).toContain('font-semibold');

    const del = screen.getByTitle('src/auth/time-drift.ts');
    expect(del.querySelector('[data-part="dir"]')?.className).toContain('text-foreground-subtle');
    expect(del.querySelector('[data-part="name"]')?.className).toContain('text-foreground-muted');
  });
});

/**
 * A stash selected in the graph: the panel heads STASH with the stash ref
 * instead of a sha, never probes rewordability (a stash message is not a
 * commit subject), and folds the third-parent untracked files into the list -
 * handing their clicks an overridden diff base.
 */
describe('ChangesCommitDetail for a stash', () => {
  const UNTRACKED_SHA = 'c0ffee020000000000000000000000000000aaaa';
  const STASH_SHA = '57a5a5a50000000000000000000000000000cafe';
  const STASH_COMMIT: GitCommit = {
    ...COMMIT,
    sha: STASH_SHA,
    subject: 'WIP on main: a1c0ffe Add the pipeline view',
    parents: ['a1c0ffee0000000000000000000000000000beef', 'idx0000', UNTRACKED_SHA],
  };

  function renderStashDetail(onOpenFile: (f: unknown, base?: unknown) => void = () => {}) {
    const loadRewordInfo = vi.fn(async () => ({}));
    const loadCommitFiles = vi.fn(async (sha: string) =>
      sha === STASH_SHA
        ? { files: [{ path: 'src/app.ts', letter: 'M' }] }
        : { files: [{ path: 'notes.md', letter: 'A' }] },
    );
    const git = {
      log: { repo: true, commits: [STASH_COMMIT], headSha: null },
      refs: {
        repo: true,
        branches: [],
        remotes: [],
        worktrees: [],
        stashes: [
          {
            index: 0,
            sha: STASH_SHA,
            parents: STASH_COMMIT.parents,
            author: 'Emma Wilson',
            email: 'emmaw@example.com',
            time: 1754050000,
            message: STASH_COMMIT.subject,
          },
        ],
        tags: [],
        fetchedAt: null,
      },
      busy: null,
      loadCommitFiles,
      loadRewordInfo,
    } as unknown as GitContextValue;
    render(
      <GitContext.Provider value={git}>
        <ChangesCommitDetail
          commit={STASH_COMMIT}
          activePath={null}
          onOpenFile={onOpenFile}
          onClose={() => {}}
        />
      </GitContext.Provider>,
    );
    return { loadRewordInfo, loadCommitFiles };
  }

  it('heads STASH with the stash ref and skips the reword probe', async () => {
    const { loadRewordInfo, loadCommitFiles } = renderStashDetail();
    expect(screen.getByText('STASH')).toBeInTheDocument();
    expect(screen.getByText('stash@{0}')).toBeInTheDocument();
    await waitFor(() => expect(loadCommitFiles).toHaveBeenCalledTimes(2));
    expect(loadRewordInfo).not.toHaveBeenCalled();
    expect(await screen.findByText('Stashed from main · 1 untracked file')).toBeInTheDocument();
  });

  it('opens an untracked file against the third-parent commit', async () => {
    const onOpenFile = vi.fn();
    renderStashDetail(onOpenFile);
    const row = await screen.findByTitle('notes.md');
    row.click();
    expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'notes.md' }), {
      sha: UNTRACKED_SHA,
      parent: null,
    });
    // The tracked file keeps the default base (stash sha vs first parent).
    screen.getByTitle('src/app.ts').click();
    expect(onOpenFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'src/app.ts' }),
      undefined,
    );
  });
});

/**
 * A reword being typed outlives the panel: leaving the Changes tool unmounts
 * it, and the edit used to be dropped with it.
 */
describe('ChangesCommitDetail reword across a remount', () => {
  async function startRewording(): Promise<ReturnType<typeof renderDetail>> {
    const detail = renderDetail(COMMIT, REWORDABLE);
    await userEvent.click(await screen.findByTitle('Edit the commit message'));
    const input = screen.getByLabelText('Commit message');
    await userEvent.clear(input);
    await userEvent.paste('Add the pipeline overview');
    return detail;
  }

  it('comes back with the edit open and the text typed', async () => {
    const first = await startRewording();
    first.view.unmount();

    renderDetail(COMMIT, REWORDABLE);
    expect(await screen.findByLabelText('Commit message')).toHaveValue('Add the pipeline overview');
  });

  it('closes the edit when HEAD moved meanwhile', async () => {
    // Whether the commit can still be reworded depends on where HEAD is - an
    // edit opened under another HEAD is off, as it is with the panel up.
    const first = await startRewording();
    first.view.unmount();

    const { loadRewordInfo } = renderDetail(
      COMMIT,
      REWORDABLE,
      'b2d0cafe0000000000000000000000000000f00d',
    );
    await waitFor(() => expect(loadRewordInfo).toHaveReturnedTimes(1));
    expect(screen.queryByLabelText('Commit message')).not.toBeInTheDocument();
  });
});
