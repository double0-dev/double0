import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SessionChangesDrawer } from './session-changes-drawer';
import { GitContext, type GitContextValue } from './git-context';
import type { GitFileStatus } from '@renderer/lib/git/types';
import { diffLanguageForPath, highlightHunk } from './diff-highlight';
import { markMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';

// No language by default, so rows render plain text; the syntax-color test
// below opts in. The real module would pull the Monaco stack into jsdom.
vi.mock('./diff-highlight', () => ({
  diffLanguageForPath: vi.fn(async () => undefined),
  highlightHunk: vi.fn(async () => new Map()),
}));

/**
 * The session drawer's file list reads by file name like the Changes tool:
 * directory muted, "/name" emphasised, root-level files plain, deleted files
 * dimmed - with the full path kept on the row's tooltip.
 */

const file = (path: string, index: string, worktree: string): GitFileStatus => ({
  path,
  index,
  worktree,
  untracked: false,
  conflicted: false,
});

function renderDrawer(files: GitFileStatus[], loadDiff = vi.fn(async () => ({}))) {
  const git = {
    status: {
      repo: true,
      branch: 'main',
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files,
      userName: null,
      userEmail: null,
      mergeMsg: null,
    },
    loadNumstat: vi.fn(async () => ({ entries: [] })),
    loadDiff,
  } as unknown as GitContextValue;
  render(
    <GitContext.Provider value={git}>
      <SessionChangesDrawer onClose={() => {}} />
    </GitContext.Provider>,
  );
}

describe('SessionChangesDrawer file rows', () => {
  it('split each path into a muted directory and an emphasised name', async () => {
    renderDrawer([
      file('src/auth/session.ts', ' ', 'M'),
      file('README.md', 'M', ' '),
      file('src/auth/legacy-skew.ts', ' ', 'D'),
    ]);

    const row = await screen.findByTitle('src/auth/session.ts');
    expect(row.querySelector('[data-part="dir"]')?.textContent).toBe('src/auth');
    expect(row.querySelector('[data-part="name"]')?.textContent).toBe('/session.ts');
    expect(row.querySelector('[data-part="dir"]')?.className).toContain('text-foreground-muted');
    expect(row.querySelector('[data-part="name"]')?.className).toContain('font-semibold');

    const root = screen.getByTitle('README.md');
    expect(root.querySelector('[data-part="dir"]')).toBeNull();
    expect(root.querySelector('[data-part="name"]')?.textContent).toBe('README.md');

    const del = screen.getByTitle('src/auth/legacy-skew.ts');
    expect(del.querySelector('[data-part="dir"]')?.className).toContain('text-foreground-subtle');
    expect(del.querySelector('[data-part="name"]')?.className).toContain('text-foreground-muted');
  });
});

describe('SessionChangesDrawer keyboard navigation', () => {
  // The drawer is a focus region (⇧⌘→ past the last tab lands here): ↑/↓ walk
  // the file rows and → / Enter open a file's diff exactly like a click - so the
  // whole drawer works without a mouse.
  const user = userEvent.setup();
  const focusedKey = (): string | null =>
    document.activeElement?.getAttribute('data-focus-key') ?? null;

  it('is a focus region whose rows ↑/↓ walk, with → / ← expanding and collapsing the diff', async () => {
    renderDrawer([file('src/auth/session.ts', ' ', 'M'), file('README.md', 'M', ' ')]);
    const first = await screen.findByTitle('src/auth/session.ts');
    expect(first.closest('[data-focus-region="drawer"]')).not.toBeNull();
    first.focus();
    expect(focusedKey()).toBe('src/auth/session.ts');

    await user.keyboard('{ArrowDown}');
    expect(focusedKey()).toBe('README.md');
    // No wrap at the end.
    await user.keyboard('{ArrowDown}');
    expect(focusedKey()).toBe('README.md');

    // → opens the focused file's diff (the row reports it expanded); ← closes it.
    expect(screen.getByTitle('README.md')).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTitle('README.md')).toHaveAttribute('aria-expanded', 'true');
    // The diff body mounts (the stubbed loadDiff answers with an empty diff).
    expect(await screen.findByText('No changes in this file.')).toBeInTheDocument();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTitle('README.md')).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('{ArrowUp}');
    expect(focusedKey()).toBe('src/auth/session.ts');
  });

  it('Enter toggles the focused file’s diff like a click, and the expanded file is the region’s entry row', async () => {
    renderDrawer([file('src/auth/session.ts', ' ', 'M'), file('README.md', 'M', ' ')]);
    const row = await screen.findByTitle('README.md');
    row.focus();
    await user.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(row).toHaveAttribute('data-focus-current', 'true');
    await user.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(row).not.toHaveAttribute('data-focus-current');
  });
});

describe('SessionChangesDrawer diff rows', () => {
  // Same horizontal-scroll layout as the Changes diff (lib/git/diff-layout.ts):
  // rows paint their wash as their own background, so they sit on a canvas as
  // wide as the widest line - otherwise scrolling a long line right exposed
  // the container background past every shorter row.
  const DIFF = `diff --git a/src/auth/session.ts b/src/auth/session.ts
index 1111111..2222222 100644
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -1,2 +1,3 @@
 const keep = 1;
-const gone = 2;
+const added = 3;
+const alsoAdded = 4;
`;

  it('lays an expanded file’s rows on a max-content canvas with the hunk header pinned', async () => {
    const user = userEvent.setup();
    renderDrawer(
      [file('src/auth/session.ts', ' ', 'M')],
      vi.fn(async () => ({ diff: DIFF, binary: false })),
    );
    await user.click(await screen.findByTitle('src/auth/session.ts'));

    const row = (await screen.findByText('const added = 3;')).parentElement!;
    const canvas = row.parentElement!;
    expect(row).not.toHaveClass('min-w-full');
    expect(canvas).toHaveClass('w-max', 'min-w-full');
    expect(screen.getByText('const gone = 2;').parentElement!.parentElement).toBe(canvas);
    expect(canvas.parentElement).toHaveClass('@container', 'overflow-x-auto');

    const header = screen.getByText('@@ -1,2 +1,3 @@').parentElement!;
    expect(header).toHaveClass('sticky', 'left-0', 'w-[100cqw]');
    expect(header).not.toHaveClass('w-full');
  });
});

describe('SessionChangesDrawer refresh', () => {
  const DIFF = `diff --git a/src/auth/session.ts b/src/auth/session.ts
index 1111111..2222222 100644
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -1,2 +1,2 @@
 const keep = 1;
-const gone = 2;
+const added = 3;
`;

  it('keeps an expanded diff colored through a repo tick that changed nothing in it', async () => {
    markMonacoLoaded();
    vi.mocked(diffLanguageForPath).mockResolvedValue('typescript');
    // Every line comes back as one colored token.
    vi.mocked(highlightHunk).mockImplementation(
      async (hunk) =>
        new Map(hunk.lines.map((line) => [line, [{ text: line.text, className: 'mtk5' }]])),
    );
    let diff = DIFF;
    const loadDiff = vi.fn(async () => ({ diff, binary: false }));
    const status = {
      repo: true,
      branch: 'main',
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [file('src/auth/session.ts', ' ', 'M')],
      userName: null,
      userEmail: null,
      mergeMsg: null,
    };
    const git = (tick: object) =>
      ({
        status: { ...status, ...tick },
        loadNumstat: vi.fn(async () => ({ entries: [] })),
        loadDiff,
      }) as unknown as GitContextValue;
    const drawer = (value: GitContextValue) => (
      <GitContext.Provider value={value}>
        <SessionChangesDrawer onClose={() => {}} />
      </GitContext.Provider>
    );

    const user = userEvent.setup();
    const { rerender } = render(drawer(git({})));
    await user.click(await screen.findByTitle('src/auth/session.ts'));
    await waitFor(() => expect(screen.getByText('const added = 3;')).toHaveClass('mtk5'));
    expect(highlightHunk).toHaveBeenCalledTimes(1);

    // The agent edits some other file: the status snapshot is new, the diff
    // re-read, and it comes back byte-identical. Re-parsing it reset the
    // colors and re-highlighted - the rows blinked plain on every tick.
    rerender(drawer(git({ ahead: 0 })));
    await waitFor(() => expect(loadDiff).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(highlightHunk).toHaveBeenCalledTimes(1);
    expect(screen.getByText('const added = 3;')).toHaveClass('mtk5');

    // An edit to THIS file still re-reads, re-parses and re-colors it.
    diff = DIFF.replace('const added = 3;', 'const added = 4;');
    rerender(drawer(git({ ahead: 0 })));
    await waitFor(() => expect(screen.getByText('const added = 4;')).toHaveClass('mtk5'));
    expect(highlightHunk).toHaveBeenCalledTimes(2);
  });
});
