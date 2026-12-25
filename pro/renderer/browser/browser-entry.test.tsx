import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaneTabStrip } from '@renderer/routes/_app/-components/workspace/pane-tab-strip';
import { TerminalServerChip } from './terminal-server-chip';
import { pushServersForTests, resetServersForTests } from './servers';
import type { PaneNode, Tab } from '@renderer/lib/workspace/layout';
import { stubApi } from '@renderer/test-support';

/**
 * Ways into a browser tab:
 * the globe in a pane's actions,
 * the hold-+ menu, and the chip a terminal shows when its dev server starts.
 */

const TABS: Record<string, Tab> = {
  claude: { id: 'claude', kind: 'conversation', title: 'Claude Code', ptyId: 'pty-claude' },
  page: { id: 'page', kind: 'browser', title: 'Checkout', url: 'http://localhost:5173/checkout' },
};
const PANE: PaneNode = { type: 'pane', id: 'p1', tabs: ['claude', 'page'], activeTabId: 'claude' };

function renderStrip(
  props: Partial<React.ComponentProps<typeof PaneTabStrip>> = {},
): React.ComponentProps<typeof PaneTabStrip> {
  const all: React.ComponentProps<typeof PaneTabStrip> = {
    pane: PANE,
    tabs: TABS,
    isActivePane: true,
    dirtyTabs: new Set(),
    cwd: '/repo/acme',
    isWorktree: false,
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onCloseTabs: vi.fn(),
    onOpenInWindow: vi.fn(),
    onAddTerminal: vi.fn(),
    onAddTemplateTerminal: vi.fn(),
    onSplit: vi.fn(),
    ...props,
  };
  render(<PaneTabStrip {...all} />);
  return all;
}

/** Hold the "+" past the long-press delay. */
function holdPlus(): void {
  vi.useFakeTimers();
  const plus = screen.getByRole('button', { name: 'New terminal' });
  fireEvent.pointerDown(plus, { button: 0 });
  act(() => {
    vi.advanceTimersByTime(450);
  });
  fireEvent.pointerUp(plus);
  vi.useRealTimers();
}

beforeEach(() => {
  stubApi();
  resetServersForTests();
});
afterEach(() => cleanup());

describe('the pane actions', () => {
  it('a browser tab carries a globe in the strip', () => {
    renderStrip({ onOpenBrowser: vi.fn() });
    expect(screen.getByRole('tab', { name: /Checkout/ }).querySelector('svg')).not.toBeNull();
  });

  it('the globe opens a page beside the pane - the new-tab page, or the one dev server', async () => {
    const user = userEvent.setup();
    const onOpenBrowser = vi.fn();
    renderStrip({ onOpenBrowser });
    await user.click(screen.getByRole('button', { name: 'Open browser to the right' }));
    expect(onOpenBrowser).toHaveBeenLastCalledWith('', { split: true });
    cleanup();
    renderStrip({
      onOpenBrowser,
      servers: [{ url: 'http://localhost:5173', ptyId: 'pty-claude' }],
    });
    await user.click(screen.getByRole('button', { name: 'Open browser to the right' }));
    expect(onOpenBrowser).toHaveBeenLastCalledWith('http://localhost:5173', { split: true });
  });

  it('a torn-off terminal window has no globe', () => {
    renderStrip();
    expect(screen.queryByRole('button', { name: 'Open browser to the right' })).toBeNull();
  });

  it('the globe sits between Split right and Open in IDE', () => {
    renderStrip({ onOpenBrowser: vi.fn() });
    const names = screen
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label'))
      .filter((n) => n === 'Split right' || n === 'Open browser to the right');
    expect(names).toEqual(['Split right', 'Open browser to the right']);
  });
});

describe('holding +', () => {
  it('offers a browser tab and each dev server after the templates', async () => {
    const onOpenBrowser = vi.fn();
    renderStrip({
      onOpenBrowser,
      servers: [
        { url: 'http://localhost:5173', ptyId: 'pty-claude' },
        { url: 'http://localhost:6006', ptyId: 'pty-sb' },
      ],
    });
    holdPlus();
    expect(await screen.findByText('New tab')).toBeTruthy();
    expect(screen.getByText('Browser tab')).toBeTruthy();
    fireEvent.click(screen.getByText('localhost:6006'));
    expect(onOpenBrowser).toHaveBeenCalledWith('http://localhost:6006');
  });

  it('stays terminal-only in a torn-off terminal window', async () => {
    renderStrip();
    holdPlus();
    expect(await screen.findByText('New terminal from…')).toBeTruthy();
    expect(screen.queryByText('Browser tab')).toBeNull();
  });
});

describe('the dev-server chip', () => {
  it('appears when the terminal announces a server and opens it', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<TerminalServerChip ptyId="pty-1" onOpen={onOpen} />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => pushServersForTests('pty-1', ['http://localhost:5173']));
    expect(screen.getByRole('status').textContent).toContain('localhost:5173');
    await user.click(screen.getByRole('button', { name: /Open preview/ }));
    expect(onOpen).toHaveBeenCalledWith('http://localhost:5173');
  });

  it('stays dismissed until the server stops and starts again', async () => {
    const user = userEvent.setup();
    render(<TerminalServerChip ptyId="pty-1" onOpen={vi.fn()} />);
    act(() => pushServersForTests('pty-1', ['http://localhost:5173']));
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => pushServersForTests('pty-1', []));
    act(() => pushServersForTests('pty-1', ['http://localhost:5173']));
    expect(screen.getByRole('status')).toBeTruthy();
  });
});
