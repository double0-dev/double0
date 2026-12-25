import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useContext } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_FETCH_MS, GitProvider } from './git-provider';
import { GitContext, type GitContextValue } from './git-context';
import type { CommitAvatars, GitStatus } from '@renderer/lib/git/types';
import { stubApi } from '@renderer/test-support';

/**
 * GitProvider is the state machine behind the Changes surface: what it reads,
 * when it reads it (only the visible session; history only while the overlay is
 * open), and how it re-reads when the repo changes under it.
 *
 * The tests reach it through its own context rather than any UI, so they
 * describe the contract the Changes views consume.
 */

const ROOT = '/repo';

const STATUS: GitStatus = {
  repo: true,
  branch: 'main',
  detached: false,
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  files: [],
  userName: 'Emma Wilson',
  userEmail: 'emmaw@example.com',
  mergeMsg: null,
};

/** A bridge reply - deliberately loose, so a test can swap in an error shape
 * or a different payload without fighting the inferred literal type. */
type Reply = Record<string, unknown>;
const reply = (value: Reply) => vi.fn(async (): Promise<Reply> => value);

/** Every git bridge call the provider can make, as resolved spies. */
function fakeGit(overrides: Record<string, unknown> = {}) {
  let gitChanged: ((root: string, kind: string) => void) | null = null;
  const api = {
    status: reply({ status: STATUS }),
    refs: reply({
      refs: {
        repo: true,
        branches: [
          {
            name: 'main',
            current: true,
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            gone: false,
          },
        ],
        remotes: [],
        worktrees: [],
        stashes: [],
        tags: [],
        fetchedAt: null,
      },
    }),
    refsTrack: reply({ track: {} }),
    log: reply({ log: { repo: true, commits: [], headSha: null } }),
    logTotal: reply({ total: 0 }),
    sessionStats: reply({ stats: { add: 0, del: 0 } }),
    numstat: reply({ entries: [] }),
    diff: reply({ diff: '', binary: false }),
    commit: reply({ ok: true }),
    stage: reply({ ok: true }),
    unstage: reply({ ok: true }),
    discardAll: reply({ ok: true }),
    discardFiles: reply({ ok: true }),
    checkout: reply({ ok: true }),
    createBranch: reply({ ok: true }),
    createTag: reply({ ok: true }),
    remoteTags: reply({ tags: [] }),
    pruneRemotes: reply({ pruned: [] }),
    pushTag: reply({ ok: true }),
    deleteTag: reply({ ok: true }),
    deleteBranch: reply({ ok: true }),
    push: reply({ ok: true }),
    pushSetUpstream: reply({ ok: true }),
    pull: reply({ ok: true }),
    fetch: reply({ ok: true }),
    stashPush: reply({ ok: true }),
    stashPop: reply({ ok: true }),
    watch: reply({ ok: true }),
    unwatch: reply({ ok: true }),
    onChanged: vi.fn((cb: (root: string, kind: string) => void) => {
      gitChanged = cb;
      return () => {
        gitChanged = null;
      };
    }),
    commitAvatars: reply({ avatars: null }),
    locate: reply({ index: -1, sha: null }),
    commitFiles: reply({ files: [] }),
    show: reply({ content: null }),
    showBinary: reply({ bytes: new Uint8Array() }),
    conflict: reply({ conflict: null }),
    resolve: reply({ ok: true }),
    merge: reply({ ok: true, conflicts: false }),
    commitMerge: reply({ ok: true }),
    abortMerge: reply({ ok: true }),
    applyPatch: reply({ ok: true }),
    reword: reply({ ok: true }),
    rewordInfo: reply({ info: null }),
    ...overrides,
  };
  return { api, emitChanged: (root = ROOT, kind = 'history') => gitChanged?.(root, kind) };
}

let git: ReturnType<typeof fakeGit>;

/** Mount the provider and hand back the live context value. */
const UNRESOLVED = Symbol('cwd still resolving');

/** Publishes the live context into a ref. Module-level so a `rerender` can
 * mount the same probe against new provider props. */
function Probe({ seenRef }: { seenRef: { current: GitContextValue | null } }) {
  seenRef.current = useContext(GitContext);
  return null;
}

function mount(
  props: { cwd?: string | null | typeof UNRESOLVED; active?: boolean; changesOpen?: boolean } = {},
) {
  const seen: { current: GitContextValue | null } = { current: null };
  const view = render(
    <GitProvider
      cwd={props.cwd === undefined ? ROOT : props.cwd === UNRESOLVED ? undefined : props.cwd}
      active={props.active ?? true}
      changesOpen={props.changesOpen ?? false}
    >
      <Probe seenRef={seen} />
    </GitProvider>,
  );
  return { ...view, ctx: seen };
}

beforeEach(() => {
  git = fakeGit();
  stubApi({
    git: git.api,
    integrations: { commitAvatars: vi.fn(async () => ({ avatars: null })) },
  });
});

describe('what it reads, and when', () => {
  it('reads status for the active session', async () => {
    const { ctx } = mount();
    await waitFor(() => expect(ctx.current?.status?.branch).toBe('main'));
    expect(git.api.status).toHaveBeenCalledWith(ROOT);
  });

  it('stays quiet for a session that is not visible', async () => {
    // Every session keeps a provider mounted; only the visible one may poll.
    mount({ active: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(git.api.status).not.toHaveBeenCalled();
    expect(git.api.refs).not.toHaveBeenCalled();
  });

  it('does not load history until the Changes overlay opens', async () => {
    const { ctx } = mount({ changesOpen: false });
    await waitFor(() => expect(git.api.status).toHaveBeenCalled());
    expect(git.api.log).not.toHaveBeenCalled();
    expect(git.api.refs).not.toHaveBeenCalled();
    expect(ctx.current?.log).toBeNull();
  });

  it('loads refs and history once the overlay is open', async () => {
    mount({ changesOpen: true });
    await waitFor(() => expect(git.api.log).toHaveBeenCalled());
    expect(git.api.refs).toHaveBeenCalledWith(ROOT);
  });

  it('does nothing at all without a project', async () => {
    const { ctx } = mount({ cwd: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(git.api.status).not.toHaveBeenCalled();
    expect(ctx.current?.cwd).toBeNull();
  });

  it('waits while the project is still resolving', async () => {
    mount({ cwd: UNRESOLVED });
    await new Promise((r) => setTimeout(r, 20));
    expect(git.api.status).not.toHaveBeenCalled();
  });

  it('reports a directory that is not a repo without erroring', async () => {
    git.api.status.mockResolvedValue({ status: { ...STATUS, repo: false } });
    const { ctx } = mount();
    await waitFor(() => expect(ctx.current?.status?.repo).toBe(false));
    expect(ctx.current?.error).toBeFalsy();
  });
});

describe('staying fresh', () => {
  it('watches the repo while it is mounted and releases it on unmount', async () => {
    const { unmount } = mount();
    await waitFor(() => expect(git.api.watch).toHaveBeenCalledWith(ROOT));
    unmount();
    await waitFor(() => expect(git.api.unwatch).toHaveBeenCalledWith(ROOT));
  });

  it('re-reads status when the repo changes underneath', async () => {
    mount();
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(1));
    git.emitChanged(ROOT, 'status');
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(2));
  });

  it('ignores a change in a different repo', async () => {
    mount();
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(1));
    git.emitChanged('/some/other/repo', 'history');
    await new Promise((r) => setTimeout(r, 20));
    expect(git.api.status).toHaveBeenCalledTimes(1);
  });

  it('re-reads for an edit inside the picked repo, reported by the parent folder watch', async () => {
    // A folder-of-repos view watches `acme/`, the parent of the repo its
    // picker aims at: an edit in `acme/api` must refresh, one in the sibling
    // `acme/web` (or `acme/api-docs`, sharing the prefix) must not.
    let fsChanged: ((root: string, paths: string[]) => void) | null = null;
    stubApi({
      git: git.api,
      integrations: { commitAvatars: vi.fn(async () => ({ avatars: null })) },
      fs: {
        onChanged: vi.fn((cb: (root: string, paths: string[]) => void) => {
          fsChanged = cb;
          return () => {
            fsChanged = null;
          };
        }),
      },
    });
    mount({ cwd: '/acme/api' });
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(1));

    fsChanged!('/acme', ['/acme/web/src/app.ts', '/acme/api-docs/guide.md']);
    await new Promise((r) => setTimeout(r, 400));
    expect(git.api.status).toHaveBeenCalledTimes(1);

    fsChanged!('/acme', ['/acme/api/src/server.ts']);
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(2));
  });

  it('re-reads status when the tool opens, even with no change event', async () => {
    // The graph re-reads on open; a status that did not showed a commit in the
    // graph under a WIP row listing the files that commit had just taken.
    const { rerender } = mount({ changesOpen: false });
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(1));
    const seen = { current: null as GitContextValue | null };
    rerender(
      <GitProvider cwd={ROOT} active changesOpen>
        <Probe seenRef={seen} />
      </GitProvider>,
    );
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(2));
  });

  it('re-reads status when the window regains focus', async () => {
    mount();
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(1));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(2));
  });

  it('keeps a hidden session quiet when the window regains focus', async () => {
    mount({ active: false });
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 20));
    expect(git.api.status).not.toHaveBeenCalled();
  });

  it('re-reads history only for a history-scoped change', async () => {
    // A plain `git add` moves the index but not the graph; re-walking history
    // on every stage is what made the tool feel slow.
    mount({ changesOpen: true });
    await waitFor(() => expect(git.api.log).toHaveBeenCalledTimes(1));

    git.emitChanged(ROOT, 'status');
    await waitFor(() => expect(git.api.status).toHaveBeenCalledTimes(2));
    expect(git.api.log).toHaveBeenCalledTimes(1);

    git.emitChanged(ROOT, 'history');
    await waitFor(() => expect(git.api.log).toHaveBeenCalledTimes(2));
  });

  it('keeps the same log when a history re-read finds nothing new', async () => {
    // The graph re-lays out every lane when the log object changes - a fetch
    // with no new commits must not cost that. A real bridge reply is a fresh
    // object every time, so the fake hands out copies too.
    const commit = { sha: 'a1', parents: [], subject: 'Initial', author: 'Emma Wilson' };
    let commits = [commit];
    git.api.log.mockImplementation(async () => ({
      log: { repo: true, commits: structuredClone(commits), headSha: 'a1' },
    }));
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.log?.commits).toHaveLength(1));
    const first = ctx.current?.log;

    git.emitChanged(ROOT, 'history');
    await waitFor(() => expect(git.api.log).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(ctx.current?.log).toBe(first);

    commits = [{ ...commit, sha: 'b2', subject: 'Second' }, commit];
    git.emitChanged(ROOT, 'history');
    await waitFor(() => expect(ctx.current?.log?.commits).toHaveLength(2));
    expect(ctx.current?.log).not.toBe(first);
  });

  it('loads the log again after switching to another repo and back', async () => {
    // Switching clears the log; an identical log in the next repo must still
    // land, or the graph stays empty.
    const { ctx, rerender } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.log).not.toBeNull());
    for (const cwd of ['/other', ROOT]) {
      rerender(
        <GitProvider cwd={cwd} active changesOpen>
          <Probe seenRef={ctx} />
        </GitProvider>,
      );
      await waitFor(() => expect(git.api.log).toHaveBeenCalledWith(cwd, expect.anything()));
      await waitFor(() => expect(ctx.current?.cwd).toBe(cwd));
      await waitFor(() => expect(ctx.current?.log).not.toBeNull());
    }
  });
});

describe('the action surface', () => {
  const ready = async () => {
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    return ctx;
  };

  it('commits through the bridge and refreshes afterwards', async () => {
    const ctx = await ready();
    const before = git.api.status.mock.calls.length;
    await ctx.current!.commit('Add the numstat drawer', '');
    expect(git.api.commit).toHaveBeenCalledWith(
      ROOT,
      'Add the numstat drawer',
      undefined,
      undefined,
    );
    await waitFor(() => expect(git.api.status.mock.calls.length).toBeGreaterThan(before));
  });

  it('passes a description through when there is one', async () => {
    const ctx = await ready();
    await ctx.current!.commit('Add it', 'Why: because.');
    expect(git.api.commit).toHaveBeenCalledWith(ROOT, 'Add it', 'Why: because.', undefined);
  });

  it('surfaces a failed action as an error the UI can clear', async () => {
    git.api.commit.mockResolvedValue({ error: 'nothing to commit' });
    const ctx = await ready();
    await ctx.current!.commit('nope', '');
    await waitFor(() => expect(ctx.current?.error).toContain('nothing to commit'));

    ctx.current!.clearError();
    await waitFor(() => expect(ctx.current?.error).toBeNull());
  });

  it('checks out a branch and re-reads', async () => {
    const ctx = await ready();
    await ctx.current!.checkout('feature/tasks');
    expect(git.api.checkout).toHaveBeenCalledWith(ROOT, 'feature/tasks');
  });

  it('creates a branch', async () => {
    const ctx = await ready();
    await ctx.current!.createBranch('feature/tasks', true);
    expect(git.api.createBranch).toHaveBeenCalledWith(ROOT, 'feature/tasks', true, undefined);
  });

  it('selects the newest commit after a pull', async () => {
    git.api.locate.mockResolvedValue({ sha: 'b2c0ffee0000000000000000000000000000cafe', index: 0 });
    const ctx = await ready();
    const res = await ctx.current!.pull();
    expect(res.ok).toBe(true);
    await waitFor(() =>
      expect(git.api.locate).toHaveBeenCalledWith(ROOT, 'HEAD', expect.anything()),
    );
    await waitFor(() =>
      expect(ctx.current?.reveal?.sha).toBe('b2c0ffee0000000000000000000000000000cafe'),
    );
  });

  it('leaves the selection alone when the pull fails', async () => {
    git.api.pull.mockResolvedValue({ error: 'fatal: Not possible to fast-forward, aborting.' });
    const ctx = await ready();
    const res = await ctx.current!.pull();
    expect(res.ok).toBe(false);
    await waitFor(() => expect(ctx.current?.error).toContain('fast-forward'));
    expect(git.api.locate).not.toHaveBeenCalledWith(ROOT, 'HEAD', expect.anything());
    expect(ctx.current?.reveal).toBeNull();
  });

  it('selects the merge commit once a merge is committed', async () => {
    git.api.locate.mockResolvedValue({ sha: 'c3c0ffee0000000000000000000000000000f00d', index: 0 });
    const ctx = await ready();
    const res = await ctx.current!.commitMerge();
    expect(res.ok).toBe(true);
    await waitFor(() =>
      expect(ctx.current?.reveal?.sha).toBe('c3c0ffee0000000000000000000000000000f00d'),
    );
  });

  it('leaves the selection alone when committing the merge fails', async () => {
    git.api.commitMerge.mockResolvedValue({ error: 'fatal: no merge in progress' });
    const ctx = await ready();
    const res = await ctx.current!.commitMerge();
    expect(res.ok).toBe(false);
    await waitFor(() => expect(ctx.current?.error).toContain('no merge'));
    expect(git.api.locate).not.toHaveBeenCalledWith(ROOT, 'HEAD', expect.anything());
    expect(ctx.current?.reveal).toBeNull();
  });

  it('creates a tag and reveals its commit', async () => {
    git.api.locate.mockResolvedValue({ sha: 'a1c0ffee0000000000000000000000000000beef', index: 0 });
    const ctx = await ready();
    const res = await ctx.current!.createTag('v1.4.0', 'Release 1.4.0', 'main');
    expect(res.ok).toBe(true);
    expect(git.api.createTag).toHaveBeenCalledWith(ROOT, 'v1.4.0', 'Release 1.4.0', 'main');
    // A lightweight tag sends no message at all.
    await ctx.current!.createTag('v1.4.1', null);
    expect(git.api.createTag).toHaveBeenCalledWith(ROOT, 'v1.4.1', undefined, undefined);
    // The new tag is what gets revealed - the graph scrolls to and selects it.
    await waitFor(() =>
      expect(git.api.locate).toHaveBeenCalledWith(ROOT, 'v1.4.0', expect.anything()),
    );
    await waitFor(() =>
      expect(ctx.current?.reveal?.sha).toBe('a1c0ffee0000000000000000000000000000beef'),
    );
  });

  it('leaves no reveal behind when the tag could not be created', async () => {
    git.api.createTag.mockResolvedValue({ error: "fatal: tag 'v1.4.0' already exists" });
    const ctx = await ready();
    const res = await ctx.current!.createTag('v1.4.0', null);
    expect(res.ok).toBe(false);
    await waitFor(() => expect(ctx.current?.error).toContain('already exists'));
    expect(git.api.locate).not.toHaveBeenCalledWith(ROOT, 'v1.4.0', expect.anything());
    expect(ctx.current?.reveal).toBeNull();
  });

  /** Refs with a remote: the tag actions need one to push to / read from. */
  const withOrigin = () =>
    git.api.refs.mockResolvedValue({
      refs: {
        repo: true,
        branches: [
          {
            name: 'main',
            current: true,
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            gone: false,
          },
        ],
        remotes: [{ name: 'origin', branches: ['main'] }],
        worktrees: [],
        stashes: [],
        tags: ['v1.0.0'],
        fetchedAt: null,
      },
    });

  it('reads the remote’s tags once the tool is open, and again after a push', async () => {
    withOrigin();
    const tags = [{ name: 'v1.0.0', sha: 'a1c0ffee0000000000000000000000000000beef' }];
    git.api.remoteTags.mockResolvedValue({ tags });
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.remoteTags).toEqual(tags));
    expect(ctx.current?.tagRemote).toBe('origin');
    expect(git.api.remoteTags).toHaveBeenCalledWith(ROOT, 'origin');

    git.api.remoteTags.mockClear();
    await ctx.current!.pushTag('v1.0.0');
    expect(git.api.pushTag).toHaveBeenCalledWith(ROOT, 'v1.0.0', 'origin');
    await waitFor(() => expect(git.api.remoteTags).toHaveBeenCalledTimes(1));
  });

  it('treats an unreachable remote as unknown, not as unpushed', async () => {
    withOrigin();
    git.api.remoteTags.mockResolvedValue({ error: 'Could not read the remote’s tags' });
    const ctx = await ready();
    await waitFor(() => expect(git.api.remoteTags).toHaveBeenCalled());
    expect(ctx.current?.remoteTags).toBeNull();
  });

  it('prunes deleted remote branches once the tool opens, re-reading refs only when some went', async () => {
    const ctx = await ready();
    await waitFor(() => expect(git.api.pruneRemotes).toHaveBeenCalledWith(ROOT));
    await waitFor(() => expect(ctx.current?.refs).not.toBeNull());
    // Nothing was stale: no extra refs read.
    const reads = git.api.refs.mock.calls.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(git.api.refs).toHaveBeenCalledTimes(reads);
  });

  it('re-reads the refs after pruning a deleted remote branch', async () => {
    git.api.pruneRemotes.mockResolvedValue({ pruned: ['origin/feature/merged'] });
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.refs).not.toBeNull());
    await waitFor(() => expect(git.api.refs.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('leaves the lists alone when a remote cannot be reached', async () => {
    git.api.pruneRemotes.mockResolvedValue({ pruned: [], error: 'Could not reach the remote' });
    const ctx = await ready();
    await waitFor(() => expect(git.api.pruneRemotes).toHaveBeenCalled());
    // Background housekeeping: never surfaces as the tool's error banner.
    expect(ctx.current?.error).toBeNull();
  });

  it('never asks a repo without remotes', async () => {
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.refs).not.toBeNull());
    expect(ctx.current?.tagRemote).toBeNull();
    expect(git.api.remoteTags).not.toHaveBeenCalled();
  });

  it('pushes the new tag right away when asked, then reveals it', async () => {
    withOrigin();
    git.api.locate.mockResolvedValue({ sha: 'a1c0ffee0000000000000000000000000000beef', index: 0 });
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.tagRemote).toBe('origin'));

    const res = await ctx.current!.createTag('v1.4.0', null, 'main', true);
    expect(res.ok).toBe(true);
    expect(git.api.createTag).toHaveBeenCalledWith(ROOT, 'v1.4.0', undefined, 'main');
    expect(git.api.pushTag).toHaveBeenCalledWith(ROOT, 'v1.4.0', 'origin');
    // Create before push - the order the two run() calls were made in.
    expect(git.api.createTag.mock.invocationCallOrder[0]).toBeLessThan(
      git.api.pushTag.mock.invocationCallOrder[0],
    );
    await waitFor(() =>
      expect(ctx.current?.reveal?.sha).toBe('a1c0ffee0000000000000000000000000000beef'),
    );
  });

  it('keeps the tag and reports when the automatic push fails', async () => {
    withOrigin();
    git.api.pushTag.mockResolvedValue({ error: 'Could not push the tag' });
    // The reveal that follows must not overwrite the push error with its own.
    git.api.locate.mockResolvedValue({ sha: 'a1c0ffee0000000000000000000000000000beef', index: 0 });
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.tagRemote).toBe('origin'));

    const res = await ctx.current!.createTag('v1.4.0', null, undefined, true);
    expect(res.ok).toBe(true); // the tag itself was created
    await waitFor(() => expect(ctx.current?.error).toContain('Could not push the tag'));
  });

  it('never pushes when the tag could not be created', async () => {
    withOrigin();
    git.api.createTag.mockResolvedValue({ error: "fatal: tag 'v1.4.0' already exists" });
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.tagRemote).toBe('origin'));
    await ctx.current!.createTag('v1.4.0', null, undefined, true);
    expect(git.api.pushTag).not.toHaveBeenCalled();
  });

  it('deletes a tag locally or on the remote', async () => {
    withOrigin();
    const ctx = await ready();
    await waitFor(() => expect(ctx.current?.tagRemote).toBe('origin'));
    await ctx.current!.deleteTag('v1.0.0', 'local');
    expect(git.api.deleteTag).toHaveBeenCalledWith(ROOT, 'v1.0.0', 'local', 'origin');
    await ctx.current!.deleteTag('v1.0.0', 'remote');
    expect(git.api.deleteTag).toHaveBeenCalledWith(ROOT, 'v1.0.0', 'remote', 'origin');
  });

  it('loads a file diff through the bridge', async () => {
    git.api.diff.mockResolvedValue({ diff: '@@ -1 +1 @@\n-a\n+b\n', binary: false });
    const ctx = await ready();
    const res = await ctx.current!.loadDiff('README.md', { staged: false });
    expect(git.api.diff).toHaveBeenCalled();
    expect(JSON.stringify(res)).toContain('+b');
  });

  // A reword gives the commit a new sha. The selection held the old one, so
  // the detail pane kept showing the old message until another row was
  // clicked and this one re-selected.
  it('moves the selection onto the rewritten commit after a reword', async () => {
    git.api.reword.mockResolvedValue({ ok: true, sha: 'bbbbbbb2' });
    const ctx = await ready();
    const commit = {
      sha: 'aaaaaaa1',
      parents: ['0000000'],
      author: 'Emma Wilson',
      email: 'emmaw@example.com',
      time: 1_700_000_000,
      refs: [],
      subject: 'Fix the pipeline',
    };
    act(() => ctx.current!.setSelectedCommit(commit));
    await waitFor(() => expect(ctx.current?.selectedCommit?.sha).toBe('aaaaaaa1'));

    const res = await act(() => ctx.current!.reword('aaaaaaa1', 'Fix the production pipeline'));
    expect(res.ok).toBe(true);
    expect(git.api.reword).toHaveBeenCalledWith(ROOT, 'aaaaaaa1', 'Fix the production pipeline');
    expect(ctx.current?.selectedCommit).toEqual({
      ...commit,
      sha: 'bbbbbbb2',
      subject: 'Fix the production pipeline',
    });
  });

  it('keeps the selection when a reword fails', async () => {
    git.api.reword.mockResolvedValue({ error: 'Could not reword the commit' });
    const ctx = await ready();
    const commit = {
      sha: 'aaaaaaa1',
      parents: [],
      author: 'Emma Wilson',
      email: 'emmaw@example.com',
      time: 1_700_000_000,
      refs: [],
      subject: 'Fix the pipeline',
    };
    act(() => ctx.current!.setSelectedCommit(commit));
    await act(() => ctx.current!.reword('aaaaaaa1', 'Something else'));
    expect(ctx.current?.selectedCommit).toEqual(commit);
  });

  it('marks itself busy while an action is in flight', async () => {
    let release: (v: Reply) => void = () => {};
    git.api.commit.mockReturnValue(new Promise((r) => (release = r)));
    const ctx = await ready();

    const pending = ctx.current!.commit('slow', '');
    await waitFor(() => expect(ctx.current?.busy).toBeTruthy());
    release({ ok: true });
    await pending;
    await waitFor(() => expect(ctx.current?.busy).toBeFalsy());
  });
});

describe('pushing without an upstream', () => {
  /** A repo on a branch that has no upstream yet, but does have a remote. */
  const noUpstream = () => {
    git.api.status.mockResolvedValue({ status: { ...STATUS, upstream: null } });
    git.api.refs.mockResolvedValue({
      refs: {
        repo: true,
        branches: [
          { name: 'main', current: true, upstream: null, ahead: 0, behind: 0, gone: false },
        ],
        remotes: [{ name: 'origin', branches: ['main'] }],
        worktrees: [],
        stashes: [],
        tags: [],
        fetchedAt: null,
      },
    });
  };

  it('raises the set-upstream prompt instead of pushing blindly', async () => {
    noUpstream();
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());

    await ctx.current!.push();
    await waitFor(() => expect(ctx.current?.pushPrompt).toMatchObject({ branch: 'main' }));
    // It never reached the bridge - the banner asks first.
    expect(git.api.push).not.toHaveBeenCalled();
  });

  it('pushes with the chosen remote once confirmed', async () => {
    noUpstream();
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.refs).not.toBeNull());
    await ctx.current!.push();
    await waitFor(() => expect(ctx.current?.pushPrompt).toBeTruthy());

    await ctx.current!.confirmPushUpstream('origin', 'main');
    expect(git.api.pushSetUpstream).toHaveBeenCalledWith(ROOT, 'origin', 'main');
    await waitFor(() => expect(ctx.current?.pushPrompt).toBeFalsy());
  });

  it('drops the prompt when cancelled', async () => {
    noUpstream();
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.refs).not.toBeNull());
    await ctx.current!.push();
    await waitFor(() => expect(ctx.current?.pushPrompt).toBeTruthy());

    ctx.current!.cancelPushPrompt();
    await waitFor(() => expect(ctx.current?.pushPrompt).toBeFalsy());
    expect(git.api.pushSetUpstream).not.toHaveBeenCalled();
  });
});

/**
 * The Changes tool can be pointed at another checkout of the same repo (a
 * WORKTREES row). That re-aims every read and every action, so what it must NOT
 * do is outlive the tool: the surfaces behind the overlay - explorer
 * decorations, editor gutters, the session changes drawer - read this same root.
 */
describe('pointing the tool at another worktree', () => {
  const OTHER = `${ROOT}/.worktree/fix-auth`;

  it('re-reads the repo from the picked checkout', async () => {
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(git.api.refs).toHaveBeenCalledWith(ROOT));

    ctx.current!.setWorktree(OTHER);
    await waitFor(() => expect(ctx.current?.cwd).toBe(OTHER));
    expect(git.api.status).toHaveBeenCalledWith(OTHER);
    expect(git.api.refs).toHaveBeenCalledWith(OTHER);
  });

  it('routes actions to the picked checkout, not the session folder', async () => {
    // The whole point: committing while looking at another worktree must land
    // in that worktree, not silently in the session's.
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());

    ctx.current!.setWorktree(OTHER);
    await waitFor(() => expect(ctx.current?.cwd).toBe(OTHER));
    await ctx.current!.commit('Add retry logic', '');
    expect(git.api.commit).toHaveBeenCalledWith(OTHER, 'Add retry logic', undefined, undefined);
  });

  it('drops the pick when the overlay closes', async () => {
    // The explorer and the editor gutters share this root; a pick that outlived
    // the tool would leave them diffing against a checkout nobody is viewing.
    const { ctx, rerender } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    ctx.current!.setWorktree(OTHER);
    await waitFor(() => expect(ctx.current?.cwd).toBe(OTHER));

    rerender(
      <GitProvider cwd={ROOT} active changesOpen={false}>
        <Probe seenRef={ctx} />
      </GitProvider>,
    );
    await waitFor(() => expect(ctx.current?.cwd).toBe(ROOT));
  });

  it('drops the pick when the session under it changes', async () => {
    // A checkout picked for one session must not follow the user into the next
    // one, where it may not even be a worktree of that session's repo.
    const { ctx, rerender } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    ctx.current!.setWorktree(OTHER);
    await waitFor(() => expect(ctx.current?.cwd).toBe(OTHER));

    rerender(
      <GitProvider cwd="/other-project" active changesOpen>
        <Probe seenRef={ctx} />
      </GitProvider>,
    );
    // Same render, no frame showing the previous session's worktree.
    expect(ctx.current?.cwd).toBe('/other-project');
  });

  it('returns to the session folder when the pick is cleared', async () => {
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    ctx.current!.setWorktree(OTHER);
    await waitFor(() => expect(ctx.current?.cwd).toBe(OTHER));

    ctx.current!.setWorktree(null);
    await waitFor(() => expect(ctx.current?.cwd).toBe(ROOT));
  });
});

describe('commit avatars', () => {
  const AVATARS: CommitAvatars = {
    bySha: { a1b2c3: 'https://avatars.example/emmaw' },
    byEmail: { 'emma.wilson@acme.test': 'https://avatars.example/emmaw' },
  };
  const EMPTY: CommitAvatars = { bySha: {}, byEmail: {} };

  it('publishes the avatars the integration resolved', async () => {
    stubApi({
      git: git.api,
      integrations: { commitAvatars: vi.fn(async () => ({ avatars: AVATARS, ok: true })) },
    });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.avatars).toEqual(AVATARS));
  });

  it('keeps the avatars it has when a refresh fails', async () => {
    // Offline (or a rate-limited provider) answers with empty maps and
    // ok:false. Taking that at face value blanked every avatar in the graph.
    const commitAvatars = vi.fn(async () => ({ avatars: AVATARS, ok: true }));
    stubApi({ git: git.api, integrations: { commitAvatars } });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.avatars).toEqual(AVATARS));

    commitAvatars.mockResolvedValue({ avatars: EMPTY, ok: false });
    git.emitChanged(ROOT, 'history');
    await waitFor(() => expect(commitAvatars).toHaveBeenCalledTimes(2));
    expect(ctx.current?.avatars).toEqual(AVATARS);
  });

  it('takes an empty answer that actually resolved', async () => {
    // Disconnecting the account must clear the pictures, unlike a failure.
    const commitAvatars = vi.fn(async () => ({ avatars: AVATARS, ok: true }));
    stubApi({ git: git.api, integrations: { commitAvatars } });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.avatars).toEqual(AVATARS));

    commitAvatars.mockResolvedValue({ avatars: EMPTY, ok: true });
    git.emitChanged(ROOT, 'history');
    await waitFor(() => expect(ctx.current?.avatars).toEqual(EMPTY));
  });

  it('re-asks when the integrations change', async () => {
    // Connecting an account (or ticking `git` for the project) resolves
    // avatars that were empty a moment ago - main drops its cache on the same
    // event, so the view must ask again rather than wait out the TTL.
    const listener: { current: (() => void) | null } = { current: null };
    const commitAvatars = vi.fn(async () => ({ avatars: EMPTY, ok: true }));
    stubApi({
      git: git.api,
      integrations: {
        commitAvatars,
        onChanged: vi.fn((cb: () => void) => {
          listener.current = cb;
          return () => {
            listener.current = null;
          };
        }),
      },
    });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(commitAvatars).toHaveBeenCalledTimes(1));

    commitAvatars.mockResolvedValue({ avatars: AVATARS, ok: true });
    listener.current?.();
    await waitFor(() => expect(ctx.current?.avatars).toEqual(AVATARS));
  });
});

/**
 * A rejected push is offered as a force push ONLY after an amend or a reset
 * made here on this branch. Any other rejection means someone else pushed:
 * `--force-with-lease` passes once a fetch has seen their commits, so forcing
 * would drop them - the answer there is "pull first", never a dialog.
 */
describe('a rejected push', () => {
  const rejected = { error: '! [rejected] main -> main (non-fast-forward)', code: 'EREJECTED' };
  const confirmButton = () => screen.queryByRole('button', { name: 'Force push' });

  it('says pull first when nothing was rewritten here - no force, no dialog', async () => {
    git.api.push.mockResolvedValue(rejected);
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    const r = await ctx.current!.push();
    expect(r.ok).toBe(false);
    expect(ctx.current?.error ?? r.error).toContain('pull first');
    expect(confirmButton()).toBeNull();
    expect(git.api.push).toHaveBeenCalledTimes(1);
    expect(git.api.push).toHaveBeenCalledWith(ROOT);
  });

  it('offers the force push after an amend, and forces only once confirmed', async () => {
    git.api.push.mockImplementation(async (...args: unknown[]) =>
      (args[1] as { force?: boolean } | undefined)?.force ? { ok: true } : rejected,
    );
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    await ctx.current!.commit('fix(auth): tolerate clock skew', '', { amend: true });

    const pushing = ctx.current!.push();
    const confirm = await screen.findByRole('button', { name: 'Force push' });
    expect(git.api.push).toHaveBeenCalledTimes(1);
    await userEvent.setup({ pointerEventsCheck: 0 }).click(confirm);
    expect((await pushing).ok).toBe(true);
    expect(git.api.push).toHaveBeenLastCalledWith(ROOT, { force: true });
  });

  it('pushes nothing more when the force push is cancelled', async () => {
    git.api.push.mockResolvedValue(rejected);
    Object.assign(git.api, { reset: vi.fn(async () => ({ ok: true })) });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    await ctx.current!.reset('a1c0ffee0000000000000000000000000000beef', 'hard');

    const pushing = ctx.current!.push();
    await screen.findByRole('button', { name: 'Force push' });
    await userEvent
      .setup({ pointerEventsCheck: 0 })
      .click(screen.getByRole('button', { name: 'Cancel' }));
    expect((await pushing).ok).toBe(false);
    expect(git.api.push).toHaveBeenCalledTimes(1);
  });

  it('forgets the rewrite once a pull brings the branch back in line', async () => {
    git.api.push.mockResolvedValue(rejected);
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    await ctx.current!.commit('fix(auth): tolerate clock skew', '', { amend: true });
    await ctx.current!.pull();
    await ctx.current!.push();
    expect(confirmButton()).toBeNull();
  });
});

/**
 * The background fetch behind PULL's count: new commits on the remote show up
 * (count, graph, REMOTE rows) without anyone clicking Fetch or Pull. The UI
 * re-reads through the git-dir watcher, as after any fetch.
 */
describe('fetching in the background', () => {
  it('fetches once the tool opens, and never while it is closed', async () => {
    const { ctx, rerender } = mount({ changesOpen: false });
    await waitFor(() => expect(ctx.current?.status).not.toBeNull());
    expect(git.api.fetch).not.toHaveBeenCalled();
    rerender(
      <GitProvider cwd={ROOT} active changesOpen>
        <Probe seenRef={ctx} />
      </GitProvider>,
    );
    // Marked background: on a remote host nothing may prompt.
    await waitFor(() => expect(git.api.fetch).toHaveBeenCalledWith(ROOT, { background: true }));
  });

  it('fetches again on its interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      mount({ changesOpen: true });
      await waitFor(() => expect(git.api.fetch).toHaveBeenCalledTimes(1));
      await act(async () => {
        vi.advanceTimersByTime(AUTO_FETCH_MS);
      });
      await waitFor(() => expect(git.api.fetch).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failed fetch out of the error banner and the busy state', async () => {
    git.api.fetch.mockResolvedValue({ error: 'Could not resolve host: example.com' });
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(git.api.fetch).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(ctx.current?.error).toBeNull();
    expect(ctx.current?.busy).toBeNull();
  });

  it('holds a pull until the fetch in flight finishes', async () => {
    // Both write remote refs: run together, one fails on git's ref lock.
    let finishFetch: (v: Reply) => void = () => {};
    git.api.fetch.mockImplementation(() => new Promise<Reply>((r) => (finishFetch = r)));
    const { ctx } = mount({ changesOpen: true });
    await waitFor(() => expect(git.api.fetch).toHaveBeenCalled());
    let pulled: Promise<unknown> = Promise.resolve();
    act(() => {
      pulled = ctx.current!.pull();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(git.api.pull).not.toHaveBeenCalled();
    expect(ctx.current?.busy).toBe('pull');
    await act(async () => {
      finishFetch({ ok: true });
      await pulled;
    });
    expect(git.api.pull).toHaveBeenCalled();
  });
});
