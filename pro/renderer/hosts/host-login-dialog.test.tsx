import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import { addHost, getHosts, removeHost } from './hosts-store';

const platform = vi.hoisted(() => ({ windows: false }));
vi.mock('@renderer/lib/settings/keyboard-shortcuts', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/settings/keyboard-shortcuts')>()),
  get isWindows() {
    return platform.windows;
  },
}));
// The login terminal itself is the pool's; here only what the dialog does with its output.
vi.mock('@renderer/routes/_app/-components/workspace/terminal-view', () => ({
  TerminalView: ({ initialCommand }: { initialCommand: string }) => (
    <pre data-testid="login-terminal">{initialCommand}</pre>
  ),
}));
import { HostLoginDialog } from './host-login-dialog';

describe('HostLoginDialog - the first connect in a terminal', () => {
  let hostId: string;
  let output: ((data: string) => void) | null;

  const status = (over: Record<string, unknown>) =>
    applyHostStatuses([
      {
        id: hostId,
        state: 'needs-login',
        message: null,
        details: null,
        facts: null,
        since: null,
        caps: [],
        ...over,
      } as never,
    ]);

  function api() {
    return stubApi({
      hosts: {
        onChanged: vi.fn(() => () => {}),
        statuses: vi.fn(() => new Promise(() => {})),
        loginCommand: vi.fn(async () => 'ssh -- build-box'),
        connect: vi.fn(async () => null),
        loginClosed: vi.fn(async () => true),
      },
      terminal: {
        onActivity: vi.fn((_id: string, cb: (data: string) => void) => {
          output = cb;
          return () => {};
        }),
        dispose: vi.fn(),
      },
    });
  }

  beforeEach(() => {
    platform.windows = false;
    output = null;
    resetHostStatusesForTest();
    for (const h of getHosts()) removeHost(h.id);
    hostId = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    }).id;
  });

  afterEach(async () => {
    cleanup();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it('tells main the login got through, so a refusal after it is final where ssh keeps no master', async () => {
    const stub = api();
    render(<HostLoginDialog hostId={hostId} />);
    await screen.findByTestId('login-terminal');
    await waitFor(() => expect(output).not.toBeNull());
    act(() => output!('Last login: Mon\r\ndouble0-ok\r\n'));
    expect(stub.hosts.connect).toHaveBeenCalledWith(hostId, { afterLogin: true });
    // Once only, however much more the tab prints.
    act(() => output!('double0-ok\r\n'));
    expect(stub.hosts.connect).toHaveBeenCalledTimes(1);
  });

  it('shows why the host still cannot connect, in the dialog', async () => {
    api();
    render(<HostLoginDialog hostId={hostId} />);
    await screen.findByTestId('login-terminal');
    act(() =>
      status({
        state: 'error',
        message: 'build-box needs a key ssh can use without asking',
      }),
    );
    expect(screen.getByRole('alert').textContent).toMatch(/needs a key ssh can use/);
  });

  it('never promises a reused sign-in on Windows', async () => {
    api();
    platform.windows = true;
    render(<HostLoginDialog hostId={hostId} />);
    expect(screen.getByText(/cannot reuse a sign-in/)).toBeTruthy();
    expect(screen.queryByText(/later connections reuse this sign-in/)).toBeNull();
  });
});
