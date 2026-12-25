import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangesMerge } from './changes-merge';
import { GitContext, type GitContextValue } from './git-context';
import type { HlToken } from './diff-highlight';
import type { GitConflict } from '@renderer/lib/git/types';

// Monaco never loads under jsdom. The readiness hook fires at once and the
// highlighter is a stub: plain (no language) by default so the layout tests
// below see raw text spans, colored per test where the tokens are the point.
const hl = vi.hoisted(() => ({
  diffLanguageForPath: vi.fn<(path: string) => Promise<string | undefined>>(),
  highlightLines: vi.fn<(lines: string[], languageId: string) => Promise<HlToken[][] | null>>(),
}));
vi.mock('./diff-highlight', () => hl);
vi.mock('@renderer/lib/monaco/monaco-loaded', () => ({
  isMonacoLoaded: () => true,
  markMonacoLoaded: () => {},
  onMonacoLoaded: (fn: () => void) => {
    fn();
    return () => {};
  },
}));

beforeEach(() => {
  hl.diffLanguageForPath.mockReset();
  hl.diffLanguageForPath.mockResolvedValue(undefined);
  hl.highlightLines.mockReset();
  hl.highlightLines.mockResolvedValue(null);
});

/**
 * The merge view's three scrollers (pane A, pane B, output) paint each row's
 * side wash as the row's own background, so - like the Changes diff - rows sit
 * on a canvas as wide as the widest line. See lib/git/diff-layout.ts.
 */

const conflict: GitConflict = {
  base: 'shared\nold\n',
  ours: 'shared\nours line\n',
  theirs: 'shared\ntheirs line\n',
  oursSha: 'abc1234',
  theirsSha: 'def5678',
  theirsName: 'feature/acme',
  op: 'merge',
};

function renderMerge() {
  const git = {
    status: {
      repo: true,
      branch: 'main',
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [
        {
          path: 'src/auth/session.ts',
          index: 'U',
          worktree: 'U',
          untracked: false,
          conflicted: true,
        },
      ],
      userName: null,
      userEmail: null,
      mergeMsg: null,
    },
    busy: null,
    loadConflict: vi.fn(async () => ({ conflict })),
  } as unknown as GitContextValue;
  render(
    <GitContext.Provider value={git}>
      <ChangesMerge path="src/auth/session.ts" onClose={() => {}} />
    </GitContext.Provider>,
  );
}

describe('ChangesMerge horizontal-scroll layout', () => {
  it('lays every pane and the output on a canvas as wide as the widest line', async () => {
    renderMerge();

    // "shared" is a same-chunk line: it appears once per pane and once in the
    // output, so it reaches all three scrollers.
    const rows = (await screen.findAllByText('shared')).map((el) => el.parentElement!);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).not.toHaveClass('min-w-full');
      const canvas = row.parentElement!;
      expect(canvas).toHaveClass('w-max', 'min-w-full');
      expect(canvas.parentElement).toHaveClass('overflow-auto');
    }

    // Conflict rows share the pane's canvas with the same-chunk rows.
    const oursRow = screen.getByText('ours line').parentElement!;
    expect(oursRow).not.toHaveClass('min-w-full');
    expect(oursRow.parentElement).toBe(rows[0].parentElement);
    const theirsRow = screen.getByText('theirs line').parentElement!;
    expect(theirsRow.parentElement).toBe(rows[1].parentElement);
  });

  it('keeps the pane the offset parent of conflict rows so conflict navigation still scrolls', async () => {
    renderMerge();
    const oursRow = (await screen.findByText('ours line')).parentElement!;
    // scrollToConflict reads `offsetTop` against pane A; an unpositioned
    // canvas must not become the offset parent in between.
    expect(oursRow.parentElement).not.toHaveClass('relative');
    expect(oursRow.parentElement!.parentElement).toHaveClass('relative', 'overflow-auto');
  });
});

/**
 * The merge view is a Changes code surface like the diff view: its code rows
 * carry the Changes font setting and Monaco's syntax tokens. Without these the
 * panes rendered as bare app-font text next to a highlighted diff.
 */
describe('ChangesMerge code styling', () => {
  it('applies the Changes font to the panes and the output, not the toolbar', async () => {
    renderMerge();
    const scrollers = (await screen.findAllByText('shared')).map(
      (el) => el.closest('.overflow-auto') as HTMLElement,
    );
    expect(scrollers).toHaveLength(3);
    for (const scroller of scrollers) {
      expect(scroller.style.fontFamily).not.toBe('');
      expect(scroller.style.fontSize).toMatch(/^\d+px$/);
    }
    // The file path lives in the toolbar; no ancestor overrides its font.
    for (
      let el: HTMLElement | null = screen.getByText('src/auth/session.ts');
      el;
      el = el.parentElement
    ) {
      expect(el.style.fontFamily).toBe('');
    }
  });

  it('colors both panes and the output with Monaco tokens, one colorize per side', async () => {
    hl.diffLanguageForPath.mockResolvedValue('typescript');
    hl.highlightLines.mockImplementation(async (lines) =>
      lines.map((text) => [{ text, className: 'mtk9' }]),
    );
    renderMerge();

    // Each side is colorized as one whole document.
    await waitFor(() => expect(hl.highlightLines).toHaveBeenCalledTimes(2));
    expect(hl.diffLanguageForPath).toHaveBeenCalledWith('src/auth/session.ts');
    expect(hl.highlightLines).toHaveBeenCalledWith(['shared', 'ours line'], 'typescript');
    expect(hl.highlightLines).toHaveBeenCalledWith(['shared', 'theirs line'], 'typescript');

    // Pane A, pane B and the output row all render the token span.
    await waitFor(() =>
      expect(screen.getAllByText('shared', { selector: '.mtk9' })).toHaveLength(3),
    );
    expect(screen.getByText('ours line')).toHaveClass('mtk9');
    expect(screen.getByText('theirs line')).toHaveClass('mtk9');

    // Taking a side copies its lines into the output already colored - from the
    // side's tokens by source line, so no re-tokenize happens on a pick.
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Take all A lines of conflict 1'));
    await waitFor(() =>
      expect(screen.getAllByText('ours line', { selector: '.mtk9' })).toHaveLength(2),
    );
    expect(hl.highlightLines).toHaveBeenCalledTimes(2);
  });

  it('keeps plain text when the language is unknown', async () => {
    renderMerge();
    const el = await screen.findByText('ours line');
    expect(el.className).not.toMatch(/mtk/);
    expect(hl.highlightLines).not.toHaveBeenCalled();
  });
});

/**
 * Unsaved picks outlive the view. Leaving the Changes tool (another rail tab)
 * unmounts the resolver; coming back to the same conflict must find the picks
 * where they were - they used to be dropped with the view.
 */
describe('ChangesMerge picks across a remount', () => {
  const PATH = 'src/auth/session.ts';

  function mount(loadConflict: () => Promise<{ conflict: GitConflict }>) {
    const git = {
      cwd: '/Users/emmaw/code/production-pipeline',
      status: null,
      busy: null,
      loadConflict: vi.fn(loadConflict),
      resolveConflict: vi.fn(async () => ({ ok: true, error: null })),
    } as unknown as GitContextValue;
    const view = render(
      <GitContext.Provider value={git}>
        <ChangesMerge path={PATH} onClose={() => {}} />
      </GitContext.Provider>,
    );
    return { git, view };
  }

  async function takeA(): Promise<void> {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByLabelText('Take all A lines of conflict 1'));
    await screen.findByText('1 / 1 resolved');
  }

  it('hands the picks back for the same conflict', async () => {
    const first = mount(async () => ({ conflict }));
    await takeA();
    first.view.unmount();

    mount(async () => ({ conflict }));
    expect(await screen.findByText('1 / 1 resolved')).toBeTruthy();
    expect(screen.getByLabelText('Take all A lines of conflict 1')).toBeChecked();
  });

  it('starts clean when the conflict was re-created with other content', async () => {
    // A pick names a chunk by index; on other stages that index means another
    // block of lines, so the old picks must not be applied.
    const first = mount(async () => ({ conflict }));
    await takeA();
    first.view.unmount();

    mount(async () => ({ conflict: { ...conflict, theirs: 'shared\nanother line\n' } }));
    expect(await screen.findByText('0 / 1 resolved')).toBeTruthy();
  });

  it('forgets the picks once the file is saved', async () => {
    const first = mount(async () => ({ conflict }));
    await takeA();
    await userEvent
      .setup({ pointerEventsCheck: 0 })
      .click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(first.git.resolveConflict).toHaveBeenCalled());
    first.view.unmount();

    // The same stages again (the user re-ran the merge): nothing carried over.
    mount(async () => ({ conflict }));
    expect(await screen.findByText('0 / 1 resolved')).toBeTruthy();
  });
});
