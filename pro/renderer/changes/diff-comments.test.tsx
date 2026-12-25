import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitContextValue } from './git-context';
import type { GitFileStatus } from '@renderer/lib/git/types';
import { ReviewScopeContext, type ReviewScope } from '@renderer/lib/review/review-scope';
import { getSessionReview, resetReviewsForTests } from './review-store';
import { resetReviewDraftsForTests } from './review-draft';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { SessionChangesDrawer } from './session-changes-drawer';

vi.mock('./diff-highlight', () => ({
  diffLanguageForPath: vi.fn(async () => undefined),
  highlightHunk: vi.fn(async () => new Map()),
  cachedDiffLanguage: () => undefined,
  peekHunk: () => null,
}));

vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: {
    get: () => ({ runtime: null, status: 'idle' }),
    subscribeChanges: () => ({ unsubscribe: () => {} }),
  },
}));

const prompt = vi.fn<(key: string, text: string) => Promise<{ ok?: boolean; error?: string }>>();
vi.mock('../chat/chat-store', () => ({
  chatActions: { prompt: (key: string, text: string) => prompt(key, text) },
  cliViewKey: (ptyId: string) => `cli:${ptyId}`,
}));

const DIFF = `diff --git a/src/auth/session.ts b/src/auth/session.ts
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -24,3 +24,4 @@ refreshSession()
   const session = await store.get(sid);
+  const skewMs = config.auth.clockSkewMs;
   if (!session) return null;
   return session;
`;

const layout: WorkspaceLayout = {
  rootId: 'p',
  activePaneId: 'p',
  nodes: { p: { type: 'pane', id: 'p', tabs: ['conversation'], activeTabId: 'conversation' } },
  tabs: {
    conversation: {
      id: 'conversation',
      kind: 'conversation',
      title: 'Claude Code',
      ptyId: 'conversation:s1',
      startupCommand: 'claude',
    },
  },
};

const file: GitFileStatus = {
  path: 'src/auth/session.ts',
  index: ' ',
  worktree: 'M',
  untracked: false,
  conflicted: false,
};

function renderDrawer(
  scope: ReviewScope | null = { sessionId: 's1', agentCwd: '/w/acme', getLayout: () => layout },
) {
  const git = {
    cwd: '/w/acme',
    status: {
      repo: true,
      branch: 'main',
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [file],
      userName: null,
      userEmail: null,
      mergeMsg: null,
    },
    loadNumstat: vi.fn(async () => ({ entries: [] })),
    loadDiff: vi.fn(async () => ({ diff: DIFF })),
  } as unknown as GitContextValue;
  render(
    <ReviewScopeContext.Provider value={scope}>
      <GitContext.Provider value={git}>
        <SessionChangesDrawer onClose={() => {}} />
      </GitContext.Provider>
    </ReviewScopeContext.Provider>,
  );
}

async function openFileAndComment(user: ReturnType<typeof userEvent.setup>, line: number) {
  await user.click(await screen.findByTitle('src/auth/session.ts'));
  const plus = await screen.findAllByRole('button', { name: 'Comment on this line' });
  await user.click(plus[line]);
  return screen.getByRole('textbox', { name: 'Comment' });
}

beforeEach(() => {
  resetReviewsForTests();
  resetReviewDraftsForTests();
  prompt.mockReset();
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('diff comments in the session changes drawer', () => {
  it('adds a comment to the review: a card under the line and the review bar', async () => {
    const user = userEvent.setup();
    renderDrawer();
    const box = await openFileAndComment(user, 1);
    expect(screen.getByText('Comment on new line 25')).toBeTruthy();
    await user.type(box, 'Read it from the tenant');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));

    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull();
    expect(screen.getByText('Read it from the tenant')).toBeTruthy();
    expect(screen.getByText('In review')).toBeTruthy();
    expect(screen.getByText('1 comment in review')).toBeTruthy();
    expect(screen.getByText('across 1 file · to Claude Code')).toBeTruthy();
    expect(getSessionReview('s1').comments[0].anchor.lines[0].text).toBe(
      '  const skewMs = config.auth.clockSkewMs;',
    );
  });

  it('sends the review as one prompt and empties it', async () => {
    prompt.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    renderDrawer();
    await user.type(await openFileAndComment(user, 1), 'First');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    await user.click(screen.getByRole('button', { name: /^Send$/ }));

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0][0]).toBe('cli:conversation:s1');
    expect(prompt.mock.calls[0][1]).toContain('src/auth/session.ts (new line 25)');
    expect(screen.queryByText(/in review/)).toBeNull();
  });

  it('⌘↩ sends just this comment; a refusal keeps the text and says why', async () => {
    prompt.mockResolvedValueOnce({ error: 'Claude Code is waiting for an answer.' });
    const user = userEvent.setup();
    renderDrawer();
    const box = await openFileAndComment(user, 0);
    await user.type(box, 'Now please');
    await user.keyboard('{Meta>}{Enter}{/Meta}');

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Claude Code is waiting for an answer.')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement).value).toBe(
      'Now please',
    );
    expect(getSessionReview('s1').comments).toEqual([]);
  });

  it('keeps the drawer’s arrow keys out of the comment box, and Esc discards it', async () => {
    const user = userEvent.setup();
    renderDrawer();
    const box = await openFileAndComment(user, 0);
    await user.type(box, 'a');
    await user.keyboard('{ArrowUp}{ArrowDown}');
    // The drawer would have moved focus to a file row.
    expect(document.activeElement).toBe(box);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull();
  });

  it('⇧-click stretches the selection over several lines', async () => {
    const user = userEvent.setup();
    renderDrawer();
    await openFileAndComment(user, 0);
    const plus = screen.getAllByRole('button', { name: 'Comment on this line' });
    await user.keyboard('{Shift>}');
    await user.click(plus[2]);
    await user.keyboard('{/Shift}');
    expect(screen.getByText('Comment on lines 24–26')).toBeTruthy();
  });

  it('offers no comments outside a session', async () => {
    const user = userEvent.setup();
    renderDrawer(null);
    await user.click(await screen.findByTitle('src/auth/session.ts'));
    await screen.findByText(/clockSkewMs/);
    expect(screen.queryByRole('button', { name: 'Comment on this line' })).toBeNull();
  });

  it('badges a collapsed hunk with its comments', async () => {
    const user = userEvent.setup();
    renderDrawer();
    await user.type(await openFileAndComment(user, 1), 'x');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    await user.click(screen.getByRole('button', { name: 'Collapse hunk' }));
    const header = screen.getByRole('button', { name: 'Expand hunk' }).parentElement!;
    expect(within(header).getByText('1 comment')).toBeTruthy();
  });
});

describe('diff comments in the Changes tool’s split diff', () => {
  const SPLIT = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 const keep = 1;
-const gone = 2;
+const added = 3;
+const alsoAdded = 4;
`;

  it('comments on either side and opens the composer under that row', async () => {
    const { ChangesDiff } = await import('./changes-diff');
    const { parseUnifiedDiff } = await import('@renderer/lib/git/diff');
    const git = { busy: null, applyHunk: vi.fn(), cwd: '/w/acme' } as unknown as GitContextValue;
    const user = userEvent.setup();
    render(
      <ReviewScopeContext.Provider
        value={{ sessionId: 's1', agentCwd: '/w/acme', getLayout: () => layout }}
      >
        <GitContext.Provider value={git}>
          <ChangesDiff
            target={{
              path: 'src/a.ts',
              letter: 'M',
              canApply: true,
              staged: false,
              reviewBase: 'unstaged',
            }}
            parsed={parseUnifiedDiff(SPLIT)}
            binary={false}
            loadError={null}
            style="split"
            onStyleChange={() => {}}
            onClose={() => {}}
          />
        </GitContext.Provider>
      </ReviewScopeContext.Provider>,
    );
    // One "+" per line: the context line once (left), the removal, two additions.
    const plus = screen.getAllByRole('button', { name: 'Comment on this line' });
    expect(plus).toHaveLength(4);
    await user.click(plus[1]); // the removal, left side
    expect(screen.getByText('Comment on removed line 2')).toBeTruthy();
    await user.click(plus[2]); // `const added = 3;`, right side
    expect(screen.getByText('Comment on new line 2')).toBeTruthy();
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'why 3?');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    const review = getSessionReview('s1');
    expect(review.comments[0].anchor).toMatchObject({ path: 'src/a.ts', base: 'unstaged' });
    expect(screen.getByText('1 comment in review')).toBeTruthy();
  });
});

describe('diff comments in the Changes tool’s inline diff', () => {
  const A = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 const keep = 1;
+const added = 3;
 const tail = 2;
`;
  const B = A.replaceAll('src/a.ts', 'src/b.ts');

  async function renderChanges(
    path: string,
    diff: string,
    scopeLayout: WorkspaceLayout = layout,
    base: 'unstaged' | 'staged' = 'unstaged',
  ) {
    const { ChangesDiff } = await import('./changes-diff');
    const { parseUnifiedDiff } = await import('@renderer/lib/git/diff');
    const git = { busy: null, applyHunk: vi.fn(), cwd: '/w/acme' } as unknown as GitContextValue;
    const tree = (p: string, d: string, b: typeof base) => (
      <ReviewScopeContext.Provider
        value={{ sessionId: 's1', agentCwd: '/w/acme', getLayout: () => scopeLayout }}
      >
        <GitContext.Provider value={git}>
          <ChangesDiff
            target={{ path: p, letter: 'M', canApply: true, staged: b === 'staged', reviewBase: b }}
            parsed={parseUnifiedDiff(d)}
            binary={false}
            loadError={null}
            style="inline"
            onStyleChange={() => {}}
            onClose={() => {}}
          />
        </GitContext.Provider>
      </ReviewScopeContext.Provider>
    );
    const view = render(tree(path, diff, base));
    return {
      rerender: (p: string, d: string, b: typeof base = base) => view.rerender(tree(p, d, b)),
    };
  }

  it('hides the old line number under the "+" on hover', async () => {
    await renderChanges('src/a.ts', A);
    const row = screen.getByText('const keep = 1;').closest('.group\\/line')!;
    expect(row.querySelector('span')?.className).toContain('group-hover/line:invisible');
  });

  it('a composer stays with its file: switching files never carries it over', async () => {
    const user = userEvent.setup();
    const view = await renderChanges('src/a.ts', A);
    await user.click(screen.getAllByRole('button', { name: 'Comment on this line' })[1]);
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'about a');
    // b.ts has the very same lines - the composer must not appear under them.
    view.rerender('src/b.ts', B);
    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull();
    // Nor on a.ts's other side (staged vs unstaged is another comparison).
    view.rerender('src/a.ts', A, 'staged');
    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull();
    view.rerender('src/a.ts', A, 'unstaged');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    expect(getSessionReview('s1').comments[0]).toMatchObject({
      displayPath: 'src/a.ts',
      anchor: { path: 'src/a.ts' },
    });
  });

  it('turns a comment Outdated when its lines are gone, keeping the old code', async () => {
    const user = userEvent.setup();
    const view = await renderChanges('src/a.ts', A);
    await user.click(screen.getAllByRole('button', { name: 'Comment on this line' })[1]);
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'rename it');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    expect(screen.getByText('In review')).toBeTruthy();
    view.rerender('src/a.ts', A.replace('const added = 3;', 'const renamed = 3;'));
    expect(screen.getByText('Outdated')).toBeTruthy();
    expect(screen.getByText('const added = 3;').tagName).toBe('PRE');
  });

  it('Send now closes the composer once the agent took it', async () => {
    prompt.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await renderChanges('src/a.ts', A);
    await user.click(screen.getAllByRole('button', { name: 'Comment on this line' })[1]);
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'go');
    await user.click(screen.getByRole('button', { name: 'Send now' }));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox', { name: 'Comment' })).toBeNull();
    expect(getSessionReview('s1').comments).toEqual([]);
  });

  it('says there is no agent and disables Send when the session has none', async () => {
    const editorOnly: WorkspaceLayout = {
      rootId: 'p',
      activePaneId: 'p',
      nodes: { p: { type: 'pane', id: 'p', tabs: ['e'], activeTabId: 'e' } },
      tabs: { e: { id: 'e', kind: 'editor', title: 'a.ts', filePath: '/w/acme/src/a.ts' } },
    };
    const user = userEvent.setup();
    await renderChanges('src/a.ts', A, editorOnly);
    await user.click(screen.getAllByRole('button', { name: 'Comment on this line' })[1]);
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'x');
    await user.click(screen.getByRole('button', { name: 'Add to review' }));
    expect(screen.getByText('No agent in this session.')).toBeTruthy();
    expect((screen.getByRole('button', { name: /^Send$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('the composer survives the agent editing the file', () => {
  const at = (header: string, extra = '') => `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
${header}
 const keep = 1;
${extra}+const added = 3;
 const tail = 2;
`;

  async function renderAt(diff: string, style: 'inline' | 'split') {
    const { ChangesDiff } = await import('./changes-diff');
    const { parseUnifiedDiff } = await import('@renderer/lib/git/diff');
    const git = { busy: null, applyHunk: vi.fn(), cwd: '/w/acme' } as unknown as GitContextValue;
    const tree = (d: string) => (
      <ReviewScopeContext.Provider
        value={{ sessionId: 's1', agentCwd: '/w/acme', getLayout: () => layout }}
      >
        <GitContext.Provider value={git}>
          <ChangesDiff
            target={{
              path: 'src/a.ts',
              letter: 'M',
              canApply: true,
              staged: false,
              reviewBase: 'unstaged',
            }}
            parsed={parseUnifiedDiff(d)}
            binary={false}
            loadError={null}
            style={style}
            onStyleChange={() => {}}
            onClose={() => {}}
          />
        </GitContext.Provider>
      </ReviewScopeContext.Provider>
    );
    const view = render(tree(diff));
    return (d: string) => view.rerender(tree(d));
  }

  it.each(['inline', 'split'] as const)(
    'keeps the same text field, focus and caret as lines shift, the hunk renumbers and the lines go (%s)',
    async (style) => {
      const user = userEvent.setup();
      const rerender = await renderAt(at('@@ -1,2 +1,3 @@'), style);
      const plus = screen.getAllByRole('button', { name: 'Comment on this line' });
      await user.click(plus[1]); // `const added = 3;`
      const box = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
      await user.type(box, 'hello world');
      box.setSelectionRange(5, 5);

      // The agent inserts a line above: the hunk header and the line's index change.
      rerender(at('@@ -10,2 +12,4 @@', '+const first = 0;\n'));
      expect(screen.getByRole('textbox', { name: 'Comment' })).toBe(box);
      expect(document.activeElement).toBe(box);
      expect(box.selectionStart).toBe(5);

      // The agent rewrites the line: the composer drops to the end of the file -
      // still the same field.
      rerender(at('@@ -10,2 +12,3 @@').replace('const added = 3;', 'const renamed = 3;'));
      expect(screen.getByRole('textbox', { name: 'Comment' })).toBe(box);
      expect(box.value).toBe('hello world');
    },
  );
});
