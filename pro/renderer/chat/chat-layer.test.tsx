import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { stubApi } from '@renderer/test-support';
import { resetChatStoreForTests } from './chat-store';
import {
  CONVERSATION_TAB_ID,
  initialLayout,
  removeTab,
  setTabView,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import { ChatLayer } from './chat-layer';

/**
 * The chat view over a terminal tab's own `claude`: once shown it stays
 * mounted while the tab flips back to its terminal, so the next flip neither
 * reloads the transcript from main nor re-renders the whole conversation.
 */

const SID = 'session-1';

function setup() {
  const cliChat = {
    open: vi.fn(async () => ({ chunks: [] })),
    release: vi.fn(),
  };
  stubApi({ cliChat, chat: { onChunks: vi.fn(() => () => {}) } });
  const base = initialLayout(SID, 'Claude Code', 'claude');
  const rects = new Map([[base.rootId, { x: 0, y: 0, width: 800, height: 600 }]]);
  const ui = (layout: WorkspaceLayout) => (
    <ChatLayer
      sessionId={SID}
      layout={layout}
      rects={rects}
      version={0}
      isActiveSession
      onActivatePane={() => {}}
      onShowTerminal={() => {}}
    />
  );
  return { cliChat, base, ui };
}

/** The positioned wrapper of each mounted chat view. */
function slots(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.pointer-events-auto')];
}

beforeEach(() => resetChatStoreForTests());
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  resetChatStoreForTests();
});

describe('ChatLayer', () => {
  it('mounts nothing for a terminal tab never shown as a chat', () => {
    const { base, ui } = setup();
    const { container } = render(ui(base));
    expect(slots(container)).toHaveLength(0);
  });

  it('keeps the chat view mounted, hidden, while the tab shows its terminal', async () => {
    const { cliChat, base, ui } = setup();
    const chat = setTabView(base, CONVERSATION_TAB_ID, 'chat');
    const { container, rerender } = render(ui(chat));
    await act(async () => {});
    expect(slots(container)).toHaveLength(1);
    expect(slots(container)[0].style.display).toBe('block');
    expect(cliChat.open).toHaveBeenCalledTimes(1);

    // Back to the terminal: still mounted, just hidden.
    const terminal = setTabView(chat, CONVERSATION_TAB_ID, null);
    rerender(ui(terminal));
    expect(slots(container)).toHaveLength(1);
    expect(slots(container)[0].style.display).toBe('none');

    // And to the chat again: shown, without asking main for the transcript again.
    rerender(ui(setTabView(terminal, CONVERSATION_TAB_ID, 'chat')));
    await act(async () => {});
    expect(slots(container)[0].style.display).toBe('block');
    expect(cliChat.open).toHaveBeenCalledTimes(1);
  });

  it('drops the kept chat view when its tab closes', () => {
    const { base, ui } = setup();
    // A second shell tab, so closing the shown one leaves a layout behind.
    const withShell: WorkspaceLayout = {
      ...base,
      tabs: {
        ...base.tabs,
        shell: { id: 'shell', kind: 'terminal', title: 'zsh', ptyId: 'pty-shell' },
      },
      nodes: {
        [base.rootId]: {
          type: 'pane',
          id: base.rootId,
          tabs: [CONVERSATION_TAB_ID, 'shell'],
          activeTabId: 'shell',
        },
      },
    };
    const shown = setTabView(withShell, 'shell', 'chat');
    const { container, rerender } = render(ui(shown));
    expect(slots(container)).toHaveLength(1);

    rerender(ui(setTabView(shown, 'shell', null)));
    expect(slots(container)).toHaveLength(1);

    rerender(ui(removeTab(shown, 'shell')));
    expect(slots(container)).toHaveLength(0);
  });
});
