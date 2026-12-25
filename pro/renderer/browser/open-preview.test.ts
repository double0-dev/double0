import { describe, expect, it } from 'vitest';
import { previewPlacement } from './open-preview';
import { addTab, initialLayout, splitPane, type Tab } from '@renderer/lib/workspace/layout';

const ROOT = 'root:s1';
const term: Tab = { id: 't1', kind: 'terminal', title: 'pnpm dev', ptyId: 'pty-1' };

describe('previewPlacement', () => {
  it('splits right of a terminal that is alone', () => {
    const l = addTab(initialLayout('s1'), ROOT, term);
    expect(previewPlacement(l, 'pty-1', 'http://localhost:5173')).toEqual({
      paneId: ROOT,
      split: 'right',
    });
  });

  it('uses the other pane when there is one', () => {
    const l = splitPane(addTab(initialLayout('s1'), ROOT, term), ROOT, 'right', 't1', {
      newPaneId: 'p2',
      splitId: 'sp',
    });
    // The terminal moved to p2; the conversation stays in the root pane.
    expect(previewPlacement(l, 'pty-1', 'http://localhost:5173')).toEqual({ paneId: ROOT });
  });

  it('leaves it to openBrowser when a tab already shows that server', () => {
    const l = addTab(addTab(initialLayout('s1'), ROOT, term), ROOT, {
      id: 'b1',
      kind: 'browser',
      title: 'Checkout',
      url: 'http://localhost:5173/checkout',
    });
    expect(previewPlacement(l, 'pty-1', 'http://localhost:5173/')).toEqual({});
  });

  it("opens beside a chat agent's chat tab", () => {
    expect(
      previewPlacement(
        initialLayout('s1', 'Codex', undefined, { view: 'chat' }),
        'chat:s1',
        'http://localhost:5173',
      ),
    ).toEqual({
      paneId: ROOT,
      split: 'right',
    });
  });

  it('opens in the active pane for a terminal it cannot find', () => {
    expect(previewPlacement(initialLayout('s1'), 'gone', 'http://localhost:5173')).toEqual({});
  });
});
