import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useContext, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangesView } from './changes-view';
import { GitProvider } from './git-provider';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import type { GitCommit, GitStash, GitStatus } from '@renderer/lib/git/types';
import { stubApi } from '@renderer/test-support';
import { diffLanguageForPath, highlightHunk } from './diff-highlight';
import { markMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';

// Plain rows unless a test opts into syntax colors - the real highlighter
// would pull the Monaco stack into jsdom.
vi.mock('./diff-highlight', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./diff-highlight')>()),
  diffLanguageForPath: vi.fn(async () => undefined),
  highlightHunk: vi.fn(async () => new Map()),
}));

/**
 * Selection in the Changes view: which commit the right-hand panel is showing.
 * A row click owns the toggle (click the selected row again to go back to the
 * working tree); a *reveal* - a commit just landed, or a tag was clicked in the
 * dock - must land on that commit and stay there. The two are separate verbs
 * because the graph consumes one reveal request from an effect that can run
 * twice for it, and a toggle would undo itself (the bug this file pins down:
 * after committing with a diff open, the new commit flashed selected and then
 * dropped back to the working tree).
 *
 * The view is driven over the real GitProvider so the whole path is covered:
 * commit → provider leaves the reveal request → refreshed log carries the row →
 * graph scrolls to it and selects it.
 */

const ROOT = '/Users/emmaw/code/production-pipeline';

const DIRTY: GitStatus = {
  repo: true,
  branch: 'main',
  detached: false,
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  files: [
    {
      path: 'src/app.ts',
      index: 'M',
      worktree: ' ',
      untracked: false,
      conflicted: false,
    },
  ],
  userName: 'Emma Wilson',
  userEmail: 'emmaw@example.com',
  mergeMsg: null,
};

/** Committing everything leaves a clean tree - the WIP row disappears with it. */
const CLEAN: GitStatus = { ...DIRTY, files: [] };

const HEAD_BEFORE: GitCommit = {
  sha: 'a1c0ffee0000000000000000000000000000beef',
  subject: 'Add the pipeline view',
  author: 'Emma Wilson',
  email: 'emmaw@example.com',
  time: 1754042400,
  parents: [],
  refs: [],
};
const COMMITTED: GitCommit = {
  sha: 'b2d0cafe0000000000000000000000000000f00d',
  subject: 'Add the changes drawer',
  author: 'James Carter',
  email: 'jamesc@example.com',
  time: 1754128800,
  parents: [HEAD_BEFORE.sha],
  refs: [],
};

/** Flipped by the commit bridge call, so the reads that follow answer for the
 * repo as it is *after* the commit - the ordering the race depends on. */
let committed = false;

function fakeGit() {
  const log = async () => ({
    log: {
      repo: true,
      commits: committed ? [COMMITTED, HEAD_BEFORE] : [HEAD_BEFORE],
      headSha: committed ? COMMITTED.sha : HEAD_BEFORE.sha,
    },
  });
  return {
    status: vi.fn(async () => ({ status: committed ? CLEAN : DIRTY })),
    refs: vi.fn(async () => ({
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
        remotes: [] as { name: string; branches: string[] }[],
        worktrees: [],
        stashes: [] as GitStash[],
        tags: [] as string[],
        fetchedAt: null,
      },
    })),
    refsTrack: vi.fn(async () => ({ track: {} })),
    log: vi.fn(log),
    logTotal: vi.fn(async () => ({ total: committed ? 2 : 1 })),
    // `git:locate` resolves HEAD to the new commit and its row index.
    locate: vi.fn(async () => ({ sha: COMMITTED.sha, index: 0 })),
    commit: vi.fn(async () => {
      committed = true;
      return { ok: true as const };
    }),
    commitFiles: vi.fn<
      (
        cwd: string,
        sha: string,
        parent: string | null,
      ) => Promise<{ files: { path: string; letter: string }[] }>
    >(async () => ({ files: [] })),
    createTag: vi.fn(async () => ({ ok: true })),
    remoteTags: vi.fn(async () => ({ tags: [] as { name: string; sha: string }[] })),
    pruneRemotes: vi.fn(async () => ({ pruned: [] as string[] })),
    fetch: vi.fn(async () => ({ ok: true })),
    pushTag: vi.fn(async () => ({ ok: true })),
    deleteTag: vi.fn(async () => ({ ok: true })),
    rewordInfo: vi.fn(async () => ({ info: null })),
    diff: vi.fn(async () => ({ diff: '', binary: false })),
    numstat: vi.fn(async () => ({ entries: [] })),
    stage: vi.fn(async () => ({ ok: true })),
    unstage: vi.fn(async () => ({ ok: true })),
    watch: vi.fn(async () => ({ ok: true })),
    unwatch: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn<(cb: (root: string, kind: 'status' | 'history') => void) => () => void>(
      () => () => {},
    ),
    sessionStats: vi.fn(async () => ({ stats: { add: 0, del: 0 } })),
  };
}

let git: ReturnType<typeof fakeGit>;

/** Publishes the live git context, so a test can fire the same commit action
 * the panel's button fires. */
function Probe({ seenRef }: { seenRef: { current: GitContextValue | null } }) {
  seenRef.current = useContext(GitContext);
  return null;
}

/**
 * `strict` mirrors the dev renderer (src/main.tsx mounts under StrictMode),
 * where every mount effect runs twice - that is what turned the reveal's
 * select-then-toggle into a lost selection.
 */
function mountView({ strict = false, mrs }: { strict?: boolean; mrs?: MergeRequestsValue } = {}) {
  const seen: { current: GitContextValue | null } = { current: null };
  const tree: ReactNode = (
    <GitProvider cwd={ROOT} active changesOpen>
      <Probe seenRef={seen} />
      {mrs ? (
        <MergeRequestsContextValue.Provider value={mrs}>
          <ChangesView />
        </MergeRequestsContextValue.Provider>
      ) : (
        <ChangesView />
      )}
    </GitProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return seen;
}

/** The commit detail panel is the proof of selection: it heads with the short
 * sha of the commit the view is showing. */
const shownCommit = (): HTMLElement | null => screen.queryByText(COMMITTED.sha.slice(0, 7));

/** The diff viewer's own chrome - present exactly while a diff (not the graph)
 * has the content area. */
const diffIsShowing = (): HTMLElement | null => screen.queryByLabelText('Back to graph');

const historyLoaded = async (seen: { current: GitContextValue | null }, count: number) =>
  waitFor(() => expect(seen.current?.log?.commits.length).toBe(count), { timeout: 2000 });

beforeEach(() => {
  committed = false;
  vi.mocked(diffLanguageForPath).mockResolvedValue(undefined);
  vi.mocked(highlightHunk).mockClear();
  git = fakeGit();
  stubApi({ git, integrations: { commitAvatars: vi.fn(async () => ({ avatars: null })) } });
});

describe('after merging the checked-out branch', () => {
  it('offers the switch to its target above the commit the panel closed onto', async () => {
    // The request panel closes once its request is merged and the side panel
    // falls back to a commit; on a clean tree there is no commit box, where
    // the offer otherwise sits, so it never showed (found filming the ship flow).
    const mrs = {
      merged: { source: 'export-dialog', target: 'main' },
      dismissMerged: vi.fn(),
      selected: null,
      items: [],
      context: null,
    } as unknown as MergeRequestsValue;
    const seen = mountView({ mrs });
    await historyLoaded(seen, 1);
    await seen.current!.commit('Add the changes drawer', '');
    await waitFor(() => expect(shownCommit()).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Switch to main and pull' })).toBeTruthy();
  });
});

describe('selecting the commit that was just made', () => {
  it('selects it while the graph is on screen', async () => {
    const seen = mountView();
    await historyLoaded(seen, 1);

    await seen.current!.commit('Add the changes drawer', '');

    await waitFor(() => expect(shownCommit()).toBeTruthy());
    expect(git.locate).toHaveBeenCalledWith(ROOT, 'HEAD', expect.anything());
  });

  it('selects it when a diff was open, so the graph mounts with the reveal pending', async () => {
    // The everyday flow: review a file's diff, then commit from the panel. The
    // reveal closes the diff, the graph mounts fresh, and its mount effect -
    // run twice under StrictMode - used to select the commit and then toggle it
    // straight back off, dropping the view onto the working tree.
    const seen = mountView({ strict: true });
    await historyLoaded(seen, 1);
    // The row renders its path as dir + name spans; the full path is its title.
    await userEvent.click(await screen.findByTitle('src/app.ts'));
    await waitFor(() => expect(diffIsShowing()).toBeTruthy());

    await seen.current!.commit('Add the changes drawer', '');

    // The reveal closes the diff, putting the graph back…
    await waitFor(() => expect(diffIsShowing()).toBeNull());
    // …and the commit it revealed is the one on the right.
    await waitFor(() => expect(shownCommit()).toBeTruthy());
    // It stays there: nothing toggles it off a beat later.
    await new Promise((r) => setTimeout(r, 50));
    expect(shownCommit()).toBeTruthy();
  });

  it('waits for the row: a log window that only carries the commit later', async () => {
    // The reveal request outlives the refresh that has not caught up yet - the
    // graph holds it until the commit's row actually exists.
    git.log.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                log: {
                  repo: true,
                  commits: committed ? [COMMITTED, HEAD_BEFORE] : [HEAD_BEFORE],
                  headSha: committed ? COMMITTED.sha : HEAD_BEFORE.sha,
                },
              }),
            120,
          ),
        ) as ReturnType<typeof git.log>,
    );
    const seen = mountView();
    await historyLoaded(seen, 1);

    await seen.current!.commit('Add the changes drawer', '');

    await waitFor(() => expect(shownCommit()).toBeTruthy(), { timeout: 2000 });
  });

  it('leaves the selection alone when the commit fails', async () => {
    git.commit.mockResolvedValue({ error: 'nothing to commit' } as never);
    const seen = mountView();
    await historyLoaded(seen, 1);

    await seen.current!.commit('Add the changes drawer', '');

    await waitFor(() => expect(seen.current?.error).toContain('nothing to commit'));
    expect(git.locate).not.toHaveBeenCalled();
    expect(shownCommit()).toBeNull();
  });

  it('survives the view unmounting: a rail tab switch away and back', async () => {
    // Switching to Sessions/Pipelines/Tasks unmounts ChangesView (only the
    // GitProvider stays). The selection lives in the provider, so coming back
    // must land on the same commit - not reset to the working tree.
    const seen: { current: GitContextValue | null } = { current: null };
    const tree = (changesOpen: boolean): ReactNode => (
      <GitProvider cwd={ROOT} active changesOpen={changesOpen}>
        <Probe seenRef={seen} />
        {changesOpen && <ChangesView />}
      </GitProvider>
    );
    const { rerender } = render(tree(true));
    await historyLoaded(seen, 1);
    await seen.current!.commit('Add the changes drawer', '');
    await waitFor(() => expect(shownCommit()).toBeTruthy());

    rerender(tree(false));
    expect(shownCommit()).toBeNull();
    rerender(tree(true));

    await waitFor(() => expect(shownCommit()).toBeTruthy());
  });

  it('takes the second reveal, when two land in a row', async () => {
    // The dock's tag/branch rows reveal too; a reveal that arrives while an
    // earlier commit is selected must move the selection, not toggle it off.
    const seen = mountView({ strict: true });
    await historyLoaded(seen, 1);
    await seen.current!.commit('Add the changes drawer', '');
    await waitFor(() => expect(shownCommit()).toBeTruthy());

    git.locate.mockResolvedValue({ sha: HEAD_BEFORE.sha, index: 1 });
    await seen.current!.revealCommit('v1.0.0');

    await waitFor(() => expect(screen.queryByText(HEAD_BEFORE.sha.slice(0, 7))).toBeTruthy());
    expect(shownCommit()).toBeNull();
  });
});

/**
 * jsdom measures every element at 0×0. The virtualizer sizes its viewport from
 * clientHeight (@tanstack/virtual-core 3.19+; offsetHeight before) and its rows
 * from offsetHeight, so stub both; the RO stub never updates them, fine for a
 * static list. clientWidth stays 0, as before: the ref-chip row fits its chips
 * to it, and the tests below read the chips from its measurement layer.
 */
function sizeViewport(): void {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
}

/**
 * Stash nodes: a `git stash list` entry renders as its own graph row (the log
 * itself never carries the stash or its plumbing commits), and selecting it
 * opens a stash-headed detail panel whose file list folds in the untracked
 * files from the stash's third-parent commit - with their diffs loading from
 * that commit, not from the stash sha.
 */
describe('stash nodes in the graph', () => {
  const UNTRACKED_SHA = 'c0ffee020000000000000000000000000000aaaa';
  const STASH = {
    index: 0,
    sha: '57a5a5a50000000000000000000000000000cafe',
    parents: [HEAD_BEFORE.sha, 'c0ffee010000000000000000000000000000bbbb', UNTRACKED_SHA],
    author: 'Emma Wilson',
    email: 'emmaw@example.com',
    time: 1754050000,
    message: 'WIP on main: a1c0ffe Add the pipeline view',
  };

  beforeEach(() => {
    // jsdom measures every element at 0×0, so the virtualized list would mount
    // no rows at all - give the scroll viewport a size (sizeViewport).
    sizeViewport();
    const plain = git.refs;
    git.refs = vi.fn(async () => {
      const r = await plain();
      return { refs: { ...r.refs, stashes: [STASH] } };
    });
    git.commitFiles = vi.fn(async (_cwd: string, sha: string) =>
      sha === STASH.sha
        ? { files: [{ path: 'src/app.ts', letter: 'M' }] }
        : { files: [{ path: 'notes.md', letter: 'A' }] },
    );
  });

  it('hangs the stash row off its parent and opens the stash detail', async () => {
    const user = userEvent.setup();
    const seen = mountView();
    await historyLoaded(seen, 1);

    const pill = await screen.findByText('stash@{0}');
    await user.click(pill);

    expect(await screen.findByText('STASH')).toBeInTheDocument();
    // The message shows on the graph row and again as the detail's subject.
    expect(screen.getAllByText(STASH.message)).toHaveLength(2);
    // The untracked file from the third parent folds into the list…
    expect(await screen.findByText('Stashed from main · 1 untracked file')).toBeInTheDocument();
    expect(git.commitFiles).toHaveBeenCalledWith(ROOT, STASH.sha, HEAD_BEFORE.sha);
    expect(git.commitFiles).toHaveBeenCalledWith(ROOT, UNTRACKED_SHA, null);

    // …and its diff loads from that commit, not from the stash sha.
    await user.click(await screen.findByTitle('notes.md'));
    await waitFor(() =>
      expect(git.diff).toHaveBeenCalledWith(ROOT, 'notes.md', {
        sha: UNTRACKED_SHA,
        parent: null,
      }),
    );
  });

  it('clicking the selected stash again returns to the working tree', async () => {
    const user = userEvent.setup();
    const seen = mountView();
    await historyLoaded(seen, 1);

    await user.click(await screen.findByText('stash@{0}'));
    expect(await screen.findByText('STASH')).toBeInTheDocument();

    // The row's pill and the detail chip both say stash@{0} - click the row's.
    await user.click(screen.getAllByText('stash@{0}')[0]);
    await waitFor(() => expect(screen.queryByText('STASH')).not.toBeInTheDocument());
  });

  it('revealing a stash (a dock stash-row click) selects its node', async () => {
    // The dock hands revealCommit the PARENT sha for the locate/scroll and the
    // stash sha as the row to select - the stash itself is outside the log.
    const seen = mountView();
    await historyLoaded(seen, 1);

    git.locate.mockResolvedValue({ sha: HEAD_BEFORE.sha, index: 0 });
    await seen.current!.revealCommit(HEAD_BEFORE.sha, STASH.sha);

    expect(await screen.findByText('STASH')).toBeInTheDocument();
    // The file list (and its untracked count) folds in after the two
    // commitFiles reads resolve - a render or two after the STASH header, so
    // it is awaited like the click test above does, not read synchronously.
    expect(await screen.findByText('Stashed from main · 1 untracked file')).toBeInTheDocument();
  });
});

/**
 * The graph's commit-row context menu carries "New tag from here…" under the
 * branch item: the dialog names the commit (short sha + subject) and the tag
 * lands on that sha - never on HEAD - with the message only when typed.
 */
describe('tagging a commit from the graph', () => {
  beforeEach(() => {
    // Same as the stash block: jsdom measures 0×0, so size the viewport or
    // the virtualized list mounts no rows to right-click.
    sizeViewport();
  });

  it('tags the right-clicked commit', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 1);

    // A plain contextmenu event: user-event's right-click sequence never
    // reaches Radix's trigger through the virtualized list under jsdom.
    fireEvent.contextMenu(screen.getByText(HEAD_BEFORE.subject));
    await user.click(await screen.findByRole('menuitem', { name: 'New tag from here…' }));

    const dialog = await screen.findByRole('dialog', { name: 'New tag' });
    expect(within(dialog).getByText(HEAD_BEFORE.sha.slice(0, 7))).toBeTruthy();
    await user.click(within(dialog).getByPlaceholderText('v1.4.0'));
    await user.paste('v1.0.0');
    // A change event rather than a click + paste: opened from the context
    // menu, the dialog's focus scope keeps focus on the auto-focused name
    // field under jsdom, so a paste would land there. Typing into the
    // message field itself is covered by new-tag-dialog.test.tsx.
    fireEvent.change(within(dialog).getByPlaceholderText('What this tag marks'), {
      target: { value: 'Release 1.0.0' },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Create tag' }));

    await waitFor(() =>
      expect(git.createTag).toHaveBeenCalledWith(ROOT, 'v1.0.0', 'Release 1.0.0', HEAD_BEFORE.sha),
    );
  });
});

/**
 * Tag pills carry presence (laptop = local, + cloud = the remote has it) and
 * open the tag menu on right-click: Push while local-only, the remote delete
 * once pushed. The remote's tags come from git:remoteTags, asked when the
 * tool is open on a repo that has a remote.
 */
describe('tag pills in the graph', () => {
  const TAGGED: GitCommit = {
    ...HEAD_BEFORE,
    refs: [{ name: 'v1.0.0', type: 'tag', head: false }],
  };

  beforeEach(() => {
    sizeViewport();
    const plainRefs = git.refs;
    git.refs = vi.fn(async () => {
      const r = await plainRefs();
      return {
        refs: {
          ...r.refs,
          remotes: [{ name: 'origin', branches: ['main'] }],
          tags: ['v1.0.0'],
        },
      };
    });
    git.log = vi.fn(async () => ({
      log: { repo: true, commits: [TAGGED], headSha: TAGGED.sha },
    }));
  });

  const pill = (): HTMLElement => screen.getByText('v1.0.0').closest('[data-tag]') as HTMLElement;

  it('shows a local-only tag with the laptop only and offers Push', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 1);
    await waitFor(() => expect(git.remoteTags).toHaveBeenCalledWith(ROOT, 'origin'));

    expect(pill().querySelector('svg.lucide-laptop')).not.toBeNull();
    expect(pill().querySelector('svg.lucide-cloud')).toBeNull();

    fireEvent.contextMenu(screen.getByText('v1.0.0'));
    await user.click(await screen.findByRole('menuitem', { name: 'Push v1.0.0 to origin' }));
    await waitFor(() => expect(git.pushTag).toHaveBeenCalledWith(ROOT, 'v1.0.0', 'origin'));
  });

  it('shows a pushed tag with the cloud and offers the remote delete instead', async () => {
    git.remoteTags.mockResolvedValue({ tags: [{ name: 'v1.0.0', sha: TAGGED.sha }] });
    const seen = mountView();
    await historyLoaded(seen, 1);
    await waitFor(() => expect(pill().querySelector('svg.lucide-cloud')).not.toBeNull());

    fireEvent.contextMenu(screen.getByText('v1.0.0'));
    expect(
      await screen.findByRole('menuitem', { name: 'Delete v1.0.0 from origin…' }),
    ).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Push/ })).toBeNull();
    // A right-click on the commit itself (not the pill) still gets the commit menu.
    await userEvent.setup({ pointerEventsCheck: 0 }).keyboard('{Escape}');
    fireEvent.contextMenu(screen.getByText(TAGGED.subject));
    expect(await screen.findByRole('menuitem', { name: 'New tag from here…' })).toBeTruthy();
  });

  it('draws a tag the remote has but the repo lacks as a hollow pill on its commit', async () => {
    git.remoteTags.mockResolvedValue({
      tags: [
        { name: 'v1.0.0', sha: TAGGED.sha },
        { name: 'v0.9.0', sha: TAGGED.sha },
      ],
    });
    const seen = mountView();
    await historyLoaded(seen, 1);
    const hollow = await screen.findByText('v0.9.0');
    const chip = hollow.closest('span.border-dashed');
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute('data-tag')).toBeNull();
    expect(chip?.querySelector('svg.lucide-cloud')).not.toBeNull();
    expect(chip?.querySelector('svg.lucide-laptop')).toBeNull();
  });
});

describe('an open working-tree diff', () => {
  const PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,2 @@
 const keep = 1;
-const gone = 2;
+const added = 3;
`;

  it('stays colored through a repo tick that left its patch unchanged', async () => {
    markMonacoLoaded();
    vi.mocked(diffLanguageForPath).mockResolvedValue('typescript');
    vi.mocked(highlightHunk).mockImplementation(
      async (hunk) =>
        new Map(hunk.lines.map((line) => [line, [{ text: line.text, className: 'mtk5' }]])),
    );
    git.diff.mockResolvedValue({ diff: PATCH, binary: false });
    // A fresh snapshot per read, like the real bridge (IPC never hands back
    // the same object) - an identical one would not even re-render.
    git.status.mockImplementation(async () => ({ status: { ...DIRTY } }));
    let tick: ((root: string, kind: 'status' | 'history') => void) | undefined;
    git.onChanged.mockImplementation((cb) => {
      tick = cb;
      return () => {};
    });

    const seen = mountView();
    await historyLoaded(seen, 1);
    await userEvent.click(await screen.findByTitle('src/app.ts'));
    await waitFor(() => expect(screen.getByText('const added = 3;')).toHaveClass('mtk5'));
    const highlights = vi.mocked(highlightHunk).mock.calls.length;
    const reads = git.diff.mock.calls.length;

    // The agent writes some other file: the watcher ticks, the status is
    // re-read (a new snapshot), the open diff re-read - and it is the same
    // patch. Re-parsing it reset the colors, so the diff blinked plain.
    tick!(ROOT, 'status');
    await waitFor(() => expect(git.diff.mock.calls.length).toBeGreaterThan(reads), {
      timeout: 2000,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(vi.mocked(highlightHunk).mock.calls.length).toBe(highlights);
    expect(screen.getByText('const added = 3;')).toHaveClass('mtk5');
  });

  /** The view as the workspace mounts it: present only while the tool is open,
   * under the session's provider, which stays mounted. */
  function ToolHost({ open }: { open: boolean }) {
    return (
      <GitProvider cwd={ROOT} active changesOpen={open}>
        {open ? <ChangesView /> : null}
      </GitProvider>
    );
  }

  it('is still open after leaving the tool for another rail tab and coming back', async () => {
    // Opening Sessions closes the Changes overlay, which unmounts the view -
    // the open file used to be view state and went with it.
    git.diff.mockResolvedValue({ diff: PATCH, binary: false });
    const { rerender } = render(<ToolHost open />);
    await userEvent.click(await screen.findByTitle('src/app.ts'));
    await screen.findByText('const added = 3;');

    rerender(<ToolHost open={false} />);
    expect(diffIsShowing()).toBeNull();

    rerender(<ToolHost open />);
    expect(await screen.findByText('const added = 3;')).toBeTruthy();
    expect(diffIsShowing()).toBeTruthy();
  });

  it('comes back scrolled where it was left', async () => {
    git.diff.mockResolvedValue({ diff: PATCH, binary: false });
    const { rerender } = render(<ToolHost open />);
    await userEvent.click(await screen.findByTitle('src/app.ts'));
    await screen.findByText('const added = 3;');
    const scroller = screen.getByTestId('diff-scroller');
    // jsdom lays nothing out; a box with no height reads as a hidden copy,
    // whose scrolls are not recorded.
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 });
    scroller.scrollTop = 420;
    scroller.scrollLeft = 36;
    fireEvent.scroll(scroller);

    rerender(<ToolHost open={false} />);
    rerender(<ToolHost open />);

    await screen.findByText('const added = 3;');
    expect(screen.getByTestId('diff-scroller').scrollTop).toBe(420);
    expect(screen.getByTestId('diff-scroller').scrollLeft).toBe(36);
  });

  it('keeps the commit message and the graph filter typed before leaving', async () => {
    const { rerender } = render(<ToolHost open />);
    const type = (placeholder: string, value: string): void => {
      fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
    };
    await screen.findByPlaceholderText('Summary (required)');
    type('Summary (required)', 'Add the changes drawer');
    type('Description', 'Lists every file the session touched.');
    type('Search commits…', 'pipeline');

    rerender(<ToolHost open={false} />);
    rerender(<ToolHost open />);

    expect(await screen.findByPlaceholderText('Summary (required)')).toHaveValue(
      'Add the changes drawer',
    );
    expect(screen.getByPlaceholderText('Description')).toHaveValue(
      'Lists every file the session touched.',
    );
    expect(screen.getByPlaceholderText('Search commits…')).toHaveValue('pipeline');
  });

  it('closes on return when its changes were staged away meanwhile', async () => {
    // Restored, the diff must not sit empty: a file whose hunks went while the
    // view was gone returns to the graph, as it would have with the view up.
    git.diff.mockResolvedValue({ diff: PATCH, binary: false });
    const { rerender } = render(<ToolHost open />);
    await userEvent.click(await screen.findByTitle('src/app.ts'));
    await screen.findByText('const added = 3;');

    rerender(<ToolHost open={false} />);
    git.diff.mockResolvedValue({ diff: '', binary: false });
    rerender(<ToolHost open />);

    await waitFor(() => expect(diffIsShowing()).toBeNull());
  });
});

/**
 * The commit menu's history actions:
 * a commit HEAD does not contain offers
 * Cherry-pick, one it contains offers Revert, and Reset opens its dialog -
 * Mixed unless another mode is picked - before git moves anything.
 */
describe('history actions from the graph', () => {
  // main: HEAD_BEFORE ← COMMITTED (HEAD); side: HEAD_BEFORE ← OTHER.
  const OTHER: GitCommit = {
    ...HEAD_BEFORE,
    sha: 'c3e0beef0000000000000000000000000000cafe',
    subject: 'feat(queue): retry failed jobs with backoff',
    parents: [HEAD_BEFORE.sha],
    time: 1754100000,
  };

  beforeEach(() => {
    sizeViewport();
    git.log = vi.fn(async () => ({
      log: { repo: true, commits: [COMMITTED, OTHER, HEAD_BEFORE], headSha: COMMITTED.sha },
    }));
    Object.assign(git, {
      cherryPick: vi.fn(async () => ({ ok: true, conflicts: false })),
      revert: vi.fn(async () => ({ ok: true, conflicts: false })),
      reset: vi.fn(async () => ({ ok: true })),
    });
  });

  const api = () =>
    git as unknown as Record<'cherryPick' | 'revert' | 'reset', ReturnType<typeof vi.fn>>;

  it('offers cherry-pick for a commit on another branch and picks it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 3);
    fireEvent.contextMenu(screen.getByText(OTHER.subject));
    expect(screen.queryByRole('menuitem', { name: 'Revert commit' })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Cherry-pick onto main' }));
    await waitFor(() => expect(api().cherryPick).toHaveBeenCalledWith(ROOT, OTHER.sha));
  });

  it('offers revert, not cherry-pick, for a commit the branch contains', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 3);
    fireEvent.contextMenu(screen.getByText(HEAD_BEFORE.subject));
    expect(screen.queryByRole('menuitem', { name: /^Cherry-pick/ })).toBeNull();
    await user.click(await screen.findByRole('menuitem', { name: 'Revert commit' }));
    await waitFor(() => expect(api().revert).toHaveBeenCalledWith(ROOT, HEAD_BEFORE.sha));
  });

  it('resets through the dialog, mixed by default and hard only when picked', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 3);
    fireEvent.contextMenu(screen.getByText(HEAD_BEFORE.subject));
    await user.click(await screen.findByRole('menuitem', { name: 'Reset main to here…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reset main' });
    // One commit (COMMITTED) leaves the branch.
    expect(dialog.textContent).toContain('1 commit leaves it.');
    expect(within(dialog).getByRole('radio', { name: /Mixed/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(within(dialog).getByRole('radio', { name: /Hard/ }));
    expect(api().reset).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Reset and discard' }));
    await waitFor(() => expect(api().reset).toHaveBeenCalledWith(ROOT, HEAD_BEFORE.sha, 'hard'));
  });

  it('counts only tracked files as what Hard throws away', async () => {
    // `reset --hard` never touches untracked files; saying it does overstates
    // the one destructive choice in the dialog.
    git.status = vi.fn(async () => ({
      status: {
        ...DIRTY,
        files: [
          ...DIRTY.files,
          { path: 'notes.md', index: '?', worktree: '?', untracked: true, conflicted: false },
        ],
      },
    }));
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const seen = mountView();
    await historyLoaded(seen, 3);
    await waitFor(() => expect(seen.current?.status?.files).toHaveLength(2));
    fireEvent.contextMenu(screen.getByText(HEAD_BEFORE.subject));
    await user.click(await screen.findByRole('menuitem', { name: 'Reset main to here…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reset main' });
    expect(dialog.textContent).toContain('and your 1 uncommitted change.');
  });

  it('asks git when the loaded history does not reach HEAD (a soloed branch)', async () => {
    // Soloed on `side`: HEAD (COMMITTED) is not in the window, so the walk
    // alone would call every row "not contained" and offer Cherry-pick even
    // for commits main already has.
    git.log = vi.fn(async () => ({
      log: { repo: true, commits: [OTHER, HEAD_BEFORE], headSha: COMMITTED.sha },
    }));
    const containsCommit = vi.fn(async (_root: string, sha: string) => ({
      contained: sha === HEAD_BEFORE.sha,
    }));
    Object.assign(git, { containsCommit });
    const seen = mountView();
    await historyLoaded(seen, 2);
    fireEvent.contextMenu(screen.getByText(HEAD_BEFORE.subject));
    expect(await screen.findByRole('menuitem', { name: 'Revert commit' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Cherry-pick/ })).toBeNull();
    expect(containsCommit).toHaveBeenCalledWith(ROOT, HEAD_BEFORE.sha);
  });

  it('switches every history action off while a cherry-pick is paused', async () => {
    git.status = vi.fn(async () => ({ status: { ...DIRTY, operation: 'cherry-pick' as const } }));
    const seen = mountView();
    await historyLoaded(seen, 3);
    await waitFor(() => expect(seen.current?.status?.operation).toBe('cherry-pick'));
    fireEvent.contextMenu(screen.getByText(OTHER.subject));
    expect(await screen.findByRole('menuitem', { name: 'Cherry-pick onto main' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});
