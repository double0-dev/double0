import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ChangesDiff, type DiffViewTarget } from './changes-diff';
import { GitContext, type GitContextValue } from './git-context';
import { parseUnifiedDiff } from '@renderer/lib/git/diff';

/**
 * Horizontal-scroll layout of the diff body. Rows paint their add/del wash as
 * their own background, so they have to be as wide as the widest line, not the
 * viewport - otherwise scrolling right past a short row exposed the container
 * background (green rows "turned white"). See lib/git/diff-layout.ts.
 */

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

const target: DiffViewTarget = {
  path: 'src/auth/session.ts',
  letter: 'M',
  canApply: true,
  staged: false,
};

function renderDiff(style: 'inline' | 'split') {
  const git = { busy: null, applyHunk: vi.fn() } as unknown as GitContextValue;
  render(
    <GitContext.Provider value={git}>
      <ChangesDiff
        target={target}
        parsed={parseUnifiedDiff(DIFF)}
        binary={false}
        loadError={null}
        style={style}
        onStyleChange={() => {}}
        onClose={() => {}}
      />
    </GitContext.Provider>,
  );
}

describe('ChangesDiff horizontal-scroll layout', () => {
  it('lays inline rows on a canvas as wide as the widest line, inside a query container', () => {
    renderDiff('inline');

    const row = screen.getByText('const added = 3;').parentElement!;
    const canvas = row.parentElement!;
    // The row itself stretches to the canvas; the canvas - not the row - is
    // what grows past the viewport.
    expect(row).not.toHaveClass('min-w-full');
    expect(canvas).toHaveClass('w-max', 'min-w-full');
    // The removed line shares the same canvas, so both washes span equally.
    expect(screen.getByText('const gone = 2;').parentElement!.parentElement).toBe(canvas);
    // `100cqw` on the pinned rows resolves against the scroll container.
    expect(canvas.parentElement).toHaveClass('@container', 'overflow-auto');
  });

  it('pins hunk headers and fold markers to the viewport instead of the canvas', () => {
    renderDiff('inline');

    // The header carries the stage/discard actions - it must stay on screen
    // while the code scrolls sideways, and stay viewport-wide so its truncated
    // context never widens the canvas.
    const header = screen.getByText('@@ -1,2 +1,3 @@').parentElement!;
    expect(header).toHaveClass('sticky', 'left-0', 'w-[100cqw]');
    expect(header).not.toHaveClass('w-full');
    expect(screen.getByText('···').parentElement).toHaveClass('sticky', 'left-0', 'w-[100cqw]');
  });

  it('keeps split mode viewport-wide, since split cells truncate instead of scrolling', () => {
    renderDiff('split');

    const cell = screen.getByText('const added = 3;').parentElement!;
    const column = cell.parentElement!;
    const splitRow = column.parentElement!;
    const canvas = splitRow.parentElement!;
    expect(splitRow).toHaveClass('w-full');
    // A max-content canvas here would grow to the untruncated text and defeat
    // the truncation.
    expect(canvas).not.toHaveClass('w-max');
    expect(canvas.parentElement).toHaveClass('@container');
  });
});
