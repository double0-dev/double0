import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';

/**
 * Settings › Hosts' per-host actions:
 * Stop all on that host only, Remove runtime (main refuses while a
 * terminal runs there - the reason is shown), and Remove host, which keeps the
 * host's sessions running unless the user says otherwise.
 */

const platform = vi.hoisted(() => ({ windows: false }));
vi.mock('@renderer/lib/settings/keyboard-shortcuts', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/settings/keyboard-shortcuts')>()),
  get isWindows() {
    return platform.windows;
  },
}));

// Radix pins `pointer-events: none` on the body while a confirm is open.
const user = userEvent.setup({ pointerEventsCheck: 0 });

const HOST = {
  id: 'build-box',
  label: 'Build box',
  target: 'emmaw@build-box',
  port: null,
  forwardAgent: false,
  useInstalledNode: false,
  addedAt: 1,
};

const stopAll = vi.fn(async (): Promise<boolean> => true);
const sync = vi.fn(async () => true);
const remove = vi.fn(async () => true);
const disconnect = vi.fn(async () => true);
const removeRuntime = vi.fn(async (): Promise<{ ok: true } | { error: string }> => ({ ok: true }));
const removeEverything = vi.fn(async (): Promise<{ ok: true } | { error: string }> => ({
  ok: true,
}));

// An imperative dialog unmounts its root 250 ms after it closes: wait it out,
// or React runs that update after this file's environment is gone and fails
// whichever file the worker runs next (CLAUDE.md › Testing gotchas).
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 300));
});

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  window.localStorage.setItem('double0-hosts', JSON.stringify([HOST]));
  stopAll.mockClear().mockResolvedValue(true);
  sync.mockClear();
  disconnect.mockClear();
  remove.mockClear();
  removeRuntime.mockClear().mockResolvedValue({ ok: true });
  removeEverything.mockClear().mockResolvedValue({ ok: true });
  stubApi({
    sessions: { stopAll },
    hosts: {
      sync,
      remove,
      removeRuntime,
      removeEverything,
      disconnect,
      connect: vi.fn(async () => null),
      statuses: vi.fn(async () => [
        {
          id: 'build-box',
          state: 'connected',
          message: null,
          details: null,
          facts: null,
          since: null,
        },
      ]),
      onChanged: vi.fn(() => () => {}),
    },
  });
});

// Core reads the hosts bridge through the extension's slot: install it into
// the registry the fresh module copies import (after the reset above).
beforeEach(async () => {
  const { installRendererExtension } = await import('@renderer/lib/extension/registry');
  const { bridgeSlots } = await import('@renderer/test-support');
  installRendererExtension(bridgeSlots());
});

async function renderSection() {
  const { HostsSettingsSection } = await import('./hosts-section');
  render(<HostsSettingsSection />);
  const row = await screen.findByTestId('host-row');
  await waitFor(() => expect(within(row).getByTestId('host-state')).toHaveTextContent('Connected'));
  return row;
}

const dialogButton = (name: string) => screen.findByRole('button', { name });

describe('HostsSettingsSection', () => {
  it('disconnects a connected host', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Disconnect' }));
    expect(disconnect).toHaveBeenCalledWith('build-box');
    // One button per state: no Connect beside it while connected.
    expect(within(row).queryByRole('button', { name: 'Connect' })).toBeNull();
  });

  it('stops the sessions of that host only, after a confirm', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Stop all sessions' }));
    await user.click(await dialogButton('Stop all on Build box'));
    await waitFor(() => expect(stopAll).toHaveBeenCalledWith('build-box'));
  });

  it('removes the runtime, and shows why main refused it', async () => {
    removeRuntime.mockResolvedValueOnce({ error: '2 terminals still run on Build box' });
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove runtime' }));
    await user.click(await dialogButton('Remove runtime'));
    await waitFor(() => expect(removeRuntime).toHaveBeenCalledWith('build-box'));
    expect(await screen.findByRole('alert')).toHaveTextContent('2 terminals still run');
  });

  // The default keeps the host's sessions running.
  it('removes a host and keeps its sessions running by default', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove host' }));
    await user.click(await dialogButton('Remove host'));
    await user.click(await dialogButton('Keep running'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('build-box'));
    expect(stopAll).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('host-row')).toBeNull());
  });

  it('stops its sessions first when asked to', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove host' }));
    await user.click(await dialogButton('Remove host'));
    await user.click(await dialogButton('Stop sessions'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('build-box'));
    expect(stopAll).toHaveBeenCalledWith('build-box');
    expect(stopAll.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
  });

  it('removes everything double0 put on the host after a confirm, and shows why main refused it', async () => {
    removeEverything.mockResolvedValueOnce({ error: 'Sessions still run there - stop them first' });
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove everything' }));
    // The confirm says what goes and what stays.
    expect(await screen.findByText(/chat histories/)).toHaveTextContent('project folders');
    await user.click(await dialogButton('Remove everything'));
    await waitFor(() => expect(removeEverything).toHaveBeenCalledWith('build-box'));
    expect(removeRuntime).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('Sessions still run there');
  });

  it('stops the sessions, then removes everything, then forgets the host', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove host' }));
    await user.click(await dialogButton('Remove host'));
    await user.click(await dialogButton('Stop and remove everything'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('build-box'));
    // The wipe is refused while terminals live there: stop first.
    expect(stopAll.mock.invocationCallOrder[0]).toBeLessThan(
      removeEverything.mock.invocationCallOrder[0],
    );
    expect(removeEverything.mock.invocationCallOrder[0]).toBeLessThan(
      remove.mock.invocationCallOrder[0],
    );
  });

  it('keeps the host listed when the wipe was refused, so it can be retried', async () => {
    removeEverything.mockResolvedValueOnce({ error: 'A double0 daemon still runs there' });
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Remove host' }));
    await user.click(await dialogButton('Remove host'));
    await user.click(await dialogButton('Stop and remove everything'));
    expect(await screen.findByRole('alert')).toHaveTextContent('A double0 daemon still runs');
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByTestId('host-row')).toBeInTheDocument();
  });

  it('turns agent forwarding on for the next connect', async () => {
    const row = await renderSection();
    const toggle = within(row).getByRole('switch', { name: 'Forward SSH agent' });
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await user.click(toggle);
    const store = await import('./hosts-store');
    expect(store.getHost('build-box')?.forwardAgent).toBe(true);
  });

  it('offers no agent forwarding on Windows, and says why', async () => {
    platform.windows = true;
    try {
      const row = await renderSection();
      const toggle = within(row).getByRole('switch', { name: 'Forward SSH agent' });
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(row).toHaveTextContent('Not available on Windows yet');
    } finally {
      platform.windows = false;
    }
  });

  it('mirrors the Forward SSH agent switch to main at once (main reconnects on it)', async () => {
    const row = await renderSection();
    await user.click(within(row).getByRole('switch', { name: 'Forward SSH agent' }));
    await waitFor(() =>
      expect(sync).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 'build-box', forwardAgent: true }),
      ]),
    );
  });

  it('says so when Stop all could not reach the host - nothing reported stopped', async () => {
    stopAll.mockResolvedValueOnce(false);
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Stop all sessions' }));
    await user.click(await dialogButton('Stop all on Build box'));
    expect(await screen.findByText('Build box is not connected')).toBeInTheDocument();
    await user.click(await dialogButton('OK'));
  });

  // A Mac host that sleeps is unreachable; keeping it awake is
  // the user's, so the row says so - and only for a Mac.
  it('notes that a Mac host must stay awake, and only for a Mac', async () => {
    const facts = (platform: string) => ({
      platform,
      libc: null,
      home: '/Users/emmaw',
      node: 'v24.22.2',
      nodeSource: 'managed',
      build: '0.6.4-abcdef012345',
      installedNodeProblem: null,
      lastConnectAt: 1,
    });
    const statuses = (platform: string) =>
      vi.fn(async () => [
        {
          id: 'build-box',
          state: 'connected',
          message: null,
          details: null,
          facts: facts(platform),
          since: null,
        },
      ]);
    window.api.hosts.statuses = statuses('darwin-arm64') as never;
    const row = await renderSection();
    expect(await within(row).findByText(/A Mac that sleeps is unreachable/)).toBeInTheDocument();
    expect(within(row).getByText(/darwin-arm64/)).toBeInTheDocument();
  });

  it('names another computer on the host: in the row, in the Stop all confirm, and Remove runtime waits', async () => {
    window.api.hosts.statuses = vi.fn(async () => [
      {
        id: 'build-box',
        state: 'connected',
        message: null,
        details: null,
        facts: null,
        since: null,
        peers: 1,
      },
    ]) as never;
    const row = await renderSection();
    expect(await within(row).findByTestId('host-peers')).toHaveTextContent(
      'Another computer is connected to Build box',
    );
    expect(within(row).getByRole('button', { name: 'Remove runtime' })).toBeDisabled();
    await user.click(within(row).getByRole('button', { name: 'Stop all sessions' }));
    expect(
      await screen.findByText(
        /Another computer is connected to Build box: its tabs show these sessions and end too/,
      ),
    ).toBeInTheDocument();
    await user.click(await dialogButton('Stop all on Build box'));
    await waitFor(() => expect(stopAll).toHaveBeenCalledWith('build-box'));
  });

  it('lists the sessions another computer runs on the host, and what opening one needs', async () => {
    window.api.hosts.sessions = vi.fn(async () => ({
      sessions: [
        {
          v: 1,
          id: '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13',
          label: 'Fix the login bug',
          agent: 'Claude Code',
          startCommand: 'claude',
          runOnNewTerminal: true,
          worktreePath: '/home/emmaw/acme/.worktree/fix-login',
          rootPath: null,
          projectPath: '/home/emmaw/acme',
          publishedAt: 1,
        },
      ],
    })) as never;
    const row = await renderSection();
    await user.click(within(row).getByRole('button', { name: 'Show sessions' }));
    expect(await within(row).findByText('Fix the login bug')).toBeInTheDocument();
    // No project on Build box holds its folder yet: it says what to add.
    expect(
      within(row).getByText(/Add a project for \/home\/emmaw\/acme on Build box first/),
    ).toBeInTheDocument();
    expect(window.api.hosts.sessions).toHaveBeenCalledWith('build-box');
  });

  // e2e 2026-10-31: a disabled Details with nothing behind it said nothing.
  it('offers Details only when there is ssh output to show', async () => {
    const row = await renderSection();
    expect(within(row).queryByRole('button', { name: 'Details' })).toBeNull();
  });

  it('shows the last ssh output behind Details', async () => {
    (window.api.hosts.statuses as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 'build-box',
        state: 'unreachable',
        message: 'Could not reach Build box',
        details: 'ssh: connect to host build-box port 22: Connection refused',
        facts: null,
      },
    ]);
    const { HostsSettingsSection } = await import('./hosts-section');
    render(<HostsSettingsSection />);
    const row = await screen.findByTestId('host-row');
    await user.click(await within(row).findByRole('button', { name: 'Details' }));
    expect(within(row).getByText(/Connection refused/)).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Hide details' })).toBeInTheDocument();
  });

  // The five actions are wider than the settings pane: they wrap, never push
  // the pane sideways (it scrolled and clipped its left edge, e2e 2026-10-31).
  it('lets the host actions wrap', async () => {
    const row = await renderSection();
    const actions = within(row).getByTestId('host-actions');
    expect(actions.className).toContain('flex-wrap');
    expect(
      within(actions).getByRole('button', { name: 'Remove host' }).parentElement!.className,
    ).toContain('flex-wrap');
  });

  it('shows no sleep note for a Linux host', async () => {
    window.api.hosts.statuses = vi.fn(async () => [
      {
        id: 'build-box',
        state: 'connected',
        message: null,
        details: null,
        facts: {
          platform: 'linux-x64',
          libc: 'glibc',
          home: '/home/emmaw',
          node: 'v24.22.2',
          nodeSource: 'managed',
          build: '0.6.4-abcdef012345',
          installedNodeProblem: null,
          lastConnectAt: 1,
        },
        since: null,
      },
    ]) as never;
    const row = await renderSection();
    await within(row).findByText(/linux-x64/);
    expect(within(row).queryByText(/A Mac that sleeps/)).toBeNull();
  });
});

describe('HostsSettingsSection › Forwards', () => {
  const ROW = {
    port: 5173,
    localPort: 52144,
    streams: 2,
    holders: [
      {
        kind: 'pty' as const,
        ptyId: 'conversation:0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f',
        label: 'Terminal',
      },
      { kind: 'manual' as const, label: 'Opened by hand' },
    ],
  };
  let rows: (typeof ROW)[];
  let changed: (() => void) | null;

  beforeEach(() => {
    rows = [ROW];
    changed = null;
    Object.assign(window.api.hosts, {
      forwards: vi.fn(async () => ({ forwards: rows })),
      forwardStop: vi.fn(async () => ({ stopped: true })),
      forwardPort: vi.fn(async (_h: string, port: number) => ({
        url: `http://127.0.0.1:4${port}`,
      })),
      onForwardsChanged: vi.fn((cb: () => void) => {
        changed = cb;
        return () => {
          changed = null;
        };
      }),
    });
  });

  it('lists each forward with who holds it and its open connections', async () => {
    const row = await renderSection();
    const forward = await within(row).findByTestId('host-forward');
    expect(forward).toHaveTextContent('Build box:5173 → 127.0.0.1:52144');
    // An unknown session reads as its terminal; the user's own open says so.
    expect(forward).toHaveTextContent('Terminal, Opened by hand · 2 connections');
    expect(window.api.hosts.forwards).toHaveBeenCalledWith('build-box');
  });

  it('stops a forward and re-reads the list', async () => {
    const row = await renderSection();
    await within(row).findByTestId('host-forward');
    rows = [];
    await user.click(within(row).getByRole('button', { name: 'Stop Build box:5173' }));
    expect(window.api.hosts.forwardStop).toHaveBeenCalledWith('build-box', 5173);
    await waitFor(() => expect(within(row).queryByTestId('host-forward')).toBeNull());
    expect(within(row).getByText(/No port of Build box is forwarded/)).toBeInTheDocument();
  });

  it('forwards a port by hand, refusing one out of range', async () => {
    const row = await renderSection();
    await within(row).findByTestId('host-forward');
    await user.click(within(row).getByRole('button', { name: /Forward a port/ }));
    const field = within(row).getByLabelText('Port on Build box');
    await user.paste('70000');
    await user.click(within(row).getByRole('button', { name: 'Forward' }));
    expect(within(row).getByRole('alert')).toHaveTextContent('Enter a port between 1 and 65535.');
    expect(window.api.hosts.forwardPort).not.toHaveBeenCalled();
    await user.clear(field);
    await user.paste('8025');
    await user.click(within(row).getByRole('button', { name: 'Forward' }));
    expect(window.api.hosts.forwardPort).toHaveBeenCalledWith('build-box', 8025);
  });

  // e2e 2026-10-31: the list was hidden while the host was away, and a
  // "Forward a port…" listener kept its local port with no way to stop it.
  it('keeps the forwards listed and stoppable while the host is away', async () => {
    (window.api.hosts.statuses as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'build-box', state: 'unreachable', message: null, details: null, facts: null },
    ]);
    const { HostsSettingsSection } = await import('./hosts-section');
    render(<HostsSettingsSection />);
    const row = await screen.findByTestId('host-row');
    await waitFor(() =>
      expect(within(row).getByTestId('host-state')).toHaveTextContent('Unreachable'),
    );
    const forward = await within(row).findByTestId('host-forward');
    expect(forward).toHaveTextContent('Build box:5173 → 127.0.0.1:52144');
    expect(within(row).getByText(/Build box is not connected/)).toBeInTheDocument();
    // Nothing new is forwarded through a host that is not there.
    expect(within(row).queryByRole('button', { name: /Forward a port/ })).toBeNull();
    rows = [];
    await user.click(within(row).getByRole('button', { name: 'Stop Build box:5173' }));
    expect(window.api.hosts.forwardStop).toHaveBeenCalledWith('build-box', 5173);
    // None left: the section goes (no empty list for a host that is away).
    await waitFor(() => expect(within(row).queryByTestId('host-forwards')).toBeNull());
  });

  it('re-reads when main says the forwards changed, and shows a refusal', async () => {
    const row = await renderSection();
    await within(row).findByTestId('host-forward');
    rows = [ROW, { ...ROW, port: 3000, localPort: 3000, streams: 1, holders: [] }];
    changed?.();
    await waitFor(() => expect(within(row).getAllByTestId('host-forward')).toHaveLength(2));
    (window.api.hosts.forwardPort as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      error: 'Build box is unreachable',
      code: 'EHOSTDOWN',
    });
    await user.click(within(row).getByRole('button', { name: /Forward a port/ }));
    await user.paste('9000');
    await user.click(within(row).getByRole('button', { name: 'Forward' }));
    expect(await within(row).findByRole('alert')).toHaveTextContent('Build box is unreachable');
  });
});
