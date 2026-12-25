import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ChangesDiff, type DiffViewTarget } from './changes-diff';
import { GitContext, type GitContextValue } from './git-context';
import { parseUnifiedDiff } from '@renderer/lib/git/diff';

/**
 * Opening a file must not paint plain text and then restyle it once Monaco's
 * async colorize lands (the rows visibly "changed style" on every click). A
 * first open holds the rows hidden until the colors arrive; a reopen colors
 * from the cache on the very first render.
 */

vi.mock('@renderer/lib/monaco/monaco-loaded', () => ({
  isMonacoLoaded: () => true,
  markMonacoLoaded: () => {},
  onMonacoLoaded: (fn: () => void) => {
    fn();
    return () => {};
  },
}));

let releaseColorize: (() => void) | null = null;
vi.mock('@renderer/lib/monaco/monaco', () => ({
  languageIdForPath: async () => 'typescript',
  colorizeText: (text: string) =>
    new Promise<string>((resolve) => {
      releaseColorize = () =>
        resolve(
          text
            .split('\n')
            .map((line) => `<span class="mtk5">${line}</span>`)
            .join('<br/>') + '<br/>',
        );
    }),
}));

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,1 +1,2 @@
 const keep = 1;
+const added = 2;
`;

const target: DiffViewTarget = { path: 'src/a.ts', letter: 'M', canApply: false, staged: false };

function renderDiff() {
  const git = { busy: null, applyHunk: vi.fn() } as unknown as GitContextValue;
  return render(
    <GitContext.Provider value={git}>
      <ChangesDiff
        target={target}
        parsed={parseUnifiedDiff(DIFF)}
        binary={false}
        loadError={null}
        style="inline"
        onStyleChange={() => {}}
        onClose={() => {}}
      />
    </GitContext.Provider>,
  );
}

const rowsCanvas = () => screen.getByText('const added = 2;').closest('.w-max')!;

describe('ChangesDiff syntax colors', () => {
  it('holds a first-opened file hidden until its colors land, then colors it from the cache on reopen', async () => {
    const first = renderDiff();
    // Plain text is in the DOM (layout kept) but not shown yet.
    expect(rowsCanvas()).toHaveClass('invisible');
    expect(screen.getByText('const added = 2;')).not.toHaveClass('mtk5');

    await vi.waitFor(() => expect(releaseColorize).not.toBeNull());
    await act(async () => {
      releaseColorize!();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(rowsCanvas()).not.toHaveClass('invisible');
    expect(screen.getByText('const added = 2;')).toHaveClass('mtk5');
    first.unmount();

    // Reopen: colored and visible on the first render, nothing to wait for.
    renderDiff();
    expect(rowsCanvas()).not.toHaveClass('invisible');
    expect(screen.getByText('const added = 2;')).toHaveClass('mtk5');
  });
});
