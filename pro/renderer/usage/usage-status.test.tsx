import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import type { UsageAccount, UsageSnapshot } from './usage-store';

/**
 * The status bar's usage item over a stubbed `window.api.usage`: what it shows
 * for the focused tab, and the popover a click opens. The store is module
 * state primed once per window, so every test imports a fresh copy.
 */

const HOUR = 60 * 60_000;

const account = (
  over: Partial<UsageAccount> & Pick<UsageAccount, 'key' | 'label'>,
): UsageAccount => ({
  provider: 'claude',
  dir: `/Users/emmaw/.claude-${over.label}`,
  explicitDir: true,
  email: 'emmaw@example.com',
  plan: 'Max',
  windows: [],
  updatedAt: Date.now() - 5 * 60_000,
  error: null,
  ...over,
});

const WORK = account({
  key: 'claude:work',
  label: 'work',
  windows: [
    { id: 'five_hour', label: 'Current session', usedPercent: 42, resetsAt: Date.now() + 2 * HOUR },
    {
      id: 'seven_day',
      label: 'Week · all models',
      usedPercent: 91,
      resetsAt: Date.now() + 72 * HOUR,
    },
  ],
});
const PERSONAL = account({
  key: 'claude:personal',
  label: 'personal',
  windows: [
    { id: 'five_hour', label: 'Current session', usedPercent: 12, resetsAt: Date.now() + HOUR },
  ],
});
const CODEX = account({
  key: 'codex:default',
  label: 'default',
  provider: 'codex',
  email: 'jamesc@example.com',
  plan: 'Plus',
  windows: [],
  error: 'Not signed in to Codex',
});

let push: ((s: UsageSnapshot) => void) | null = null;
let usage: {
  get: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  onChanged: ReturnType<typeof vi.fn>;
};

function stub(snapshot: UsageSnapshot): void {
  usage = {
    get: vi.fn(async () => snapshot),
    refresh: vi.fn(async () => snapshot),
    onChanged: vi.fn((cb: (s: UsageSnapshot) => void) => {
      push = cb;
      return () => {};
    }),
  };
  stubApi({ usage });
}

async function mount(focusedPtyId: string | null) {
  const { UsageStatusItem } = await import('./usage-status');
  const view = render(<UsageStatusItem focusedPtyId={focusedPtyId} />);
  // Let the first `get` land.
  await act(async () => {});
  return view;
}

/** The app's hosts store, as the host directory serves it. */
const BUILD_BOX = [{ id: 'h1', label: 'build-box' }];

beforeEach(() => {
  vi.resetModules();
  push = null;
});

describe('UsageStatusItem', () => {
  it('shows nothing until an account has reported', async () => {
    stub({ accounts: [], ptys: {} });
    const { container } = await mount('tab');
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the focused tab's account and its current-session percentage", async () => {
    stub({ accounts: [WORK, PERSONAL, CODEX], ptys: { 'conversation:abc': WORK.key } });
    await mount('conversation:abc');
    const button = screen.getByRole('button', { name: /Usage limits: Claude Code work/ });
    expect(button).toHaveTextContent('work');
    expect(button).toHaveTextContent('42%');
  });

  it('opens the popover on click: this tab in full, the other accounts compact', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK, PERSONAL, CODEX], ptys: { tab: WORK.key } });
    await mount('tab');
    await user.click(screen.getByRole('button', { name: /Usage limits: Claude Code work/ }));
    const dialog = screen.getByRole('dialog', { name: 'Usage limits' });
    expect(within(dialog).getByText('This tab')).toBeInTheDocument();
    expect(within(dialog).getByText('Week · all models')).toBeInTheDocument();
    expect(within(dialog).getByText('91%')).toBeInTheDocument();
    expect(within(dialog).getByText('Other accounts')).toBeInTheDocument();
    expect(within(dialog).getByText('personal')).toBeInTheDocument();
    // An account that could not be read says why instead of showing bars.
    expect(within(dialog).getByText('Not signed in to Codex')).toBeInTheDocument();
    // Opening asks main for fresh numbers (throttled there).
    expect(usage.refresh).toHaveBeenCalledWith({ force: false });
  });

  it('expands another account to its full rows', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK, PERSONAL], ptys: { tab: WORK.key } });
    await mount('tab');
    await user.click(screen.getByRole('button', { name: /Usage limits/ }));
    const toggle = screen.getByRole('button', { name: 'Claude Code personal: show limits' });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByRole('dialog')).getAllByText('Current session')).toHaveLength(2);
  });

  it('closes on Escape and on a click outside', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK], ptys: { tab: WORK.key } });
    await mount('tab');
    const button = screen.getByRole('button', { name: /Usage limits/ });
    await user.click(button);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    await user.click(button);
    await user.click(document.body);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('is a bare gauge on a tab without an agent, listing every account', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK, PERSONAL], ptys: { tab: WORK.key } });
    await mount('plain-terminal');
    const button = screen.getByRole('button', { name: 'Usage limits' });
    expect(button).not.toHaveTextContent('%');
    await user.click(button);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText('This tab')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Accounts')).toBeInTheDocument();
  });

  it('follows the pushes from main', async () => {
    stub({ accounts: [], ptys: {} });
    const { container } = await mount('tab');
    expect(container).toBeEmptyDOMElement();
    act(() => push?.({ accounts: [WORK], ptys: { tab: WORK.key } }));
    expect(screen.getByRole('button', { name: /Claude Code work/ })).toHaveTextContent('42%');
  });

  it('forces a refresh from the popover', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK], ptys: { tab: WORK.key } });
    await mount('tab');
    await user.click(screen.getByRole('button', { name: /Usage limits/ }));
    await user.click(screen.getByRole('button', { name: 'Refresh usage' }));
    expect(usage.refresh).toHaveBeenLastCalledWith({ force: true });
  });
});

// Remote sessions: a host's accounts reach this app keyed by
// machine - the focused remote tab shows its host account, every machine's
// accounts are listed under it, an unreachable host's greyed with its last
// numbers, and a host whose daemon predates `usage` says to update it.
describe('UsageStatusItem for a session on a remote host', () => {
  const HOST_WORK = account({
    key: 'host:h1|claude:/home/emmaw/.claude',
    label: 'default',
    hostId: 'h1',
    dir: '/home/emmaw/.claude',
    updatedAt: new Date(2026, 9, 31, 14, 2).getTime(),
    windows: [
      { id: 'five_hour', label: 'Current session', usedPercent: 64, resetsAt: Date.now() + HOUR },
    ],
  });
  const LOCAL_DEFAULT = account({ key: 'claude:/Users/emmaw/.claude', label: 'default' });

  async function mountWithHost(
    focusedPtyId: string | null,
    state: 'connected' | 'unreachable',
    extra: Record<string, unknown> = {},
  ) {
    window.localStorage.setItem(
      'double0-hosts',
      JSON.stringify([{ id: 'h1', label: 'build-box', target: 'build-box', port: null }]),
    );
    // The app's hosts store, as core's host directory reads it.
    (await import('@renderer/lib/hosts/host-directory')).registerHostSource({
      list: () => BUILD_BOX,
      subscribe: () => () => {},
    });
    const { applyHostStatuses } = await import('@renderer/lib/hosts/host-status');
    const { UsageStatusItem } = await import('./usage-status');
    const status = {
      id: 'h1',
      state,
      message: null,
      details: null,
      facts: null,
      since: null,
      caps: ['usage'],
    };
    applyHostStatuses([status as never]);
    render(<UsageStatusItem focusedPtyId={focusedPtyId} {...extra} />);
    await act(async () => {});
    return { applyHostStatuses, status };
  }

  it("shows the remote tab's host account as active, tagged with its machine", async () => {
    const user = userEvent.setup();
    stub({
      accounts: [LOCAL_DEFAULT, HOST_WORK],
      ptys: { 'conversation:remote': HOST_WORK.key },
    });
    await mountWithHost('conversation:remote', 'connected');
    const button = screen.getByRole('button', { name: /Usage limits/ });
    expect(button).toHaveTextContent('default · build-box');
    expect(button).toHaveTextContent('64%');
    await user.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Usage limits' });
    expect(within(dialog).getAllByText('default · build-box').length).toBeGreaterThan(0);
    // The other account is this computer's, under its machine's heading.
    expect(within(dialog).getByText('This computer')).toBeInTheDocument();
  });

  it("lists every machine's accounts as separate rows, an unreachable host's greyed", async () => {
    const user = userEvent.setup();
    stub({ accounts: [LOCAL_DEFAULT, HOST_WORK], ptys: {} });
    await mountWithHost(null, 'unreachable');
    await user.click(screen.getByRole('button', { name: /Usage limits/ }));
    const dialog = screen.getByRole('dialog', { name: 'Usage limits' });
    expect(within(dialog).getByText('This computer')).toBeInTheDocument();
    expect(within(dialog).getByText('build-box')).toBeInTheDocument();
    const row = dialog.querySelector('[data-stale]');
    expect(row).not.toBeNull();
    expect(row).toHaveTextContent('build-box is unreachable - last seen 14:02');
    // Its last numbers stay visible.
    expect(row).toHaveTextContent('64%');
  });

  it('says to update the runtime on a host whose daemon predates usage', async () => {
    const user = userEvent.setup();
    stub({ accounts: [WORK], ptys: {} });
    await mountWithHost('tab', 'connected', { updateHostLabel: 'build-box' });
    await user.click(screen.getByRole('button', { name: /Usage limits/ }));
    expect(screen.getByTestId('usage-remote')).toHaveTextContent(
      'Update the runtime on build-box to see its limits',
    );
  });
});
