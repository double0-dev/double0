import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRendererExtensionForTest } from '@renderer/lib/extension/registry';
import { hostsSlot } from './hosts-slot';
import type { HostsSlot } from '@renderer/lib/extension/types';
import type { HostStatusPayload } from '../../../src/preload/index';

/**
 * The Add host form, opened from Add
 * project's "Run on" picker and from New Session's "Add a server…" link:
 * its checks (the target reaches an ssh argv in main - an option-shaped one
 * must never get there), and what happens once the new host connects - Add
 * project picks it, New Session offers to add a project on it (a session
 * runs on its project's host, so an open session never moves).
 */

const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

let push: (statuses: HostStatusPayload[]) => void = () => {};
const connect = vi.fn<(id: string) => Promise<null>>(async () => null);
const sync = vi.fn(async () => true);
const requestLogin = vi.fn<(id: string) => Promise<boolean>>(async () => true);

function connected(id: string): HostStatusPayload {
  return { id, state: 'connected', message: null, details: null, facts: null, since: null };
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  connect.mockClear();
  sync.mockClear();
  requestLogin.mockClear();
  requestLogin.mockResolvedValue(true);
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      hosts: {
        sync,
        connect,
        statuses: vi.fn(async () => []),
        onChanged: (cb: typeof push) => {
          push = cb;
          return () => {};
        },
        onLoginNeeded: () => () => {},
        loginCommand: vi.fn(async () => null),
        loginClosed: vi.fn(async () => true),
        requestLogin,
      },
    },
  });
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

async function fill(user: ReturnType<typeof setup>, label: string, target: string, port = '') {
  const dialog = await screen.findByRole('dialog', { name: 'Add a server' });
  await user.click(within(dialog).getByLabelText('Name'));
  await user.paste(label);
  await user.click(within(dialog).getByLabelText('ssh alias or user@host'));
  await user.paste(target);
  if (port) {
    await user.click(within(dialog).getByLabelText('Port'));
    await user.paste(port);
  }
  await user.click(within(dialog).getByRole('button', { name: 'Add and connect' }));
  return dialog;
}

// New Session's Run on is the hosts slot's.
// Installed into the registry the fresh module copies import (after the reset).
beforeEach(async () => {
  const registry = await import('@renderer/lib/extension/registry');
  registry.installRendererExtension({ railTools: [], hosts: hostsSlot });
});
afterEach(() => resetRendererExtensionForTest());

describe('AddHostDialog - validation', () => {
  it('refuses an option-shaped target and a bad port, and connects nothing', async () => {
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    await fill(user, 'Evil', '-oProxyCommand=x', '70000');
    expect(screen.getByText(/Use an ssh alias or user@host/)).toBeInTheDocument();
    expect(screen.getByText('A port is 1 to 65535')).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('double0-hosts')).toBeNull();
  });

  it('asks for a name', async () => {
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    await fill(user, '', 'build-box');
    expect(screen.getByText('Give the server a name')).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('AddHostDialog - needs login', () => {
  it('shows the login tab only when main grants this window the one per host', async () => {
    // Main pushes its own ask to the main window; a second window asking for
    // the same host must not open a second ssh prompt.
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    const login = await import('./login-request');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    requestLogin.mockResolvedValueOnce(false);
    await fill(user, 'Build box', 'emmaw@build-box');
    const { getHosts } = await import('./hosts-store');
    const [host] = getHosts();
    await act(async () => push([{ ...connected(host.id), state: 'needs-login' }]));
    expect(requestLogin).toHaveBeenCalledWith(host.id);
    expect(login.currentHostLogin()).toBeNull();
    // Granted (the other window's tab closed): shown here.
    await act(async () => push([connected(host.id)]));
    await act(async () => push([{ ...connected(host.id), state: 'needs-login' }]));
    expect(login.currentHostLogin()).toBe(host.id);
  });
});

describe('AddHostDialog - from Add project', () => {
  it('picks the new host in "Run on" once it connects', async () => {
    const user = setup();
    const { RunOnPicker } = await import('./run-on-picker');
    const onChange = vi.fn();
    render(<RunOnPicker value={null} onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Add a server…' }));
    await fill(user, 'Build box', 'emmaw@build-box');

    const { getHosts } = await import('./hosts-store');
    const [host] = getHosts();
    expect(host).toMatchObject({ label: 'Build box', target: 'emmaw@build-box', port: null });
    expect(connect).toHaveBeenCalledWith(host.id);
    // Still connecting: nothing picked yet.
    expect(screen.getByTestId('add-host-status')).toHaveTextContent('Connecting');
    expect(onChange).not.toHaveBeenCalled();

    act(() => push([connected(host.id)]));
    expect(onChange).toHaveBeenCalledWith(host.id);
    // The new host is offered in the picker itself.
    expect(screen.getByRole('radio', { name: 'Build box' })).toBeInTheDocument();
  });
});

describe('AddHostDialog - switches', () => {
  // The switch once read "Coming soon" and was stuck off, though the forward
  // works: a host added with it on must connect with the agent forwarded.
  it('stores Forward SSH agent when it is turned on before connecting', async () => {
    const user = setup();
    const { RunOnPicker } = await import('./run-on-picker');
    render(<RunOnPicker value={null} onChange={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Add a server…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add a server' });
    const toggle = within(dialog).getByRole('switch', { name: 'Forward SSH agent' });
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await user.click(toggle);
    await fill(user, 'Build box', 'emmaw@build-box');
    const { getHosts } = await import('./hosts-store');
    expect(getHosts()[0]).toMatchObject({ label: 'Build box', forwardAgent: true });
    // Locked once submitted, like the other fields.
    expect(toggle).toBeDisabled();
  });
});

describe('AddHostDialog - from New Session', () => {
  it('ends with "Add a project on <label>" instead of switching the session', async () => {
    const user = setup();
    const hostsStore = await import('./hosts-store');
    const existing = hostsStore.addHost({
      label: 'Build box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    });
    const requests = await import('@renderer/lib/projects/new-project-request');
    // This test's module graph is fresh: the hosts slot goes into ITS registry.
    // Only New Session's pieces: the rest of the slot (the sign-in dialog)
    // starts terminal plumbing this test does not stub.
    (await import('@renderer/lib/extension/registry')).installRendererExtension({
      railTools: [],
      hosts: {
        statusFeed: () => window.api?.hosts,
        HostBadge: (await import('./host-badge')).HostBadge,
        newSession: {
          usePlacement: (await import('./new-session-placement')).useHostPlacement,
        },
      } as unknown as HostsSlot,
    });
    const { NewSessionDialog } =
      await import('@renderer/routes/_app/-components/new-session-dialog');
    const onOpenChange = vi.fn();
    render(
      <NewSessionDialog
        open
        onOpenChange={onOpenChange}
        onLaunch={() => {}}
        hostId={existing.id}
      />,
    );
    expect(screen.getByTestId('new-session-run-on')).toHaveTextContent('Build box');
    await user.click(screen.getByRole('button', { name: 'Add a server…' }));
    await fill(user, 'Mini', 'mini');
    const mini = hostsStore.getHosts().find((h) => h.label === 'Mini')!;
    act(() => push([connected(mini.id)]));

    const add = await screen.findByRole('button', { name: 'Add a project on Mini' });
    await user.click(add);
    // The app-level New project dialog opens with that host picked - the
    // window stays on its workspace.
    expect(requests.takeNewProjectRequest()).toEqual({ hostId: mini.id });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("AddHostDialog - a server's own private key", () => {
  const KEY =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----';

  async function fillWithKey(user: ReturnType<typeof setup>, key: string) {
    const dialog = await screen.findByRole('dialog', { name: 'Add a server' });
    await user.click(within(dialog).getByLabelText('Name'));
    await user.paste('Hetzner');
    await user.click(within(dialog).getByLabelText('ssh alias or user@host'));
    await user.paste('root@203.0.113.7');
    await user.click(within(dialog).getByRole('radio', { name: 'Private key' }));
    if (key) {
      await user.click(within(dialog).getByLabelText('Private key'));
      await user.paste(key);
    }
    await user.click(within(dialog).getByRole('button', { name: 'Add and connect' }));
    return dialog;
  }

  it('keeps the key in main BEFORE the first connect, then connects', async () => {
    // The first connect must already offer the key - a connect sent first
    // would fail into the login tab with the wrong keys.
    const order: string[] = [];
    const setKey = vi.fn(async () => {
      order.push('setKey');
      return { ok: true, fingerprint: 'SHA256:abc', type: 'ED25519', encrypted: false };
    });
    connect.mockImplementationOnce(async () => {
      order.push('connect');
      return null;
    });
    Object.assign(window.api.hosts, { setKey });
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    const { getHosts } = await import('./hosts-store');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    const dialog = await fillWithKey(user, KEY);
    await within(dialog).findByText('Key ED25519 SHA256:abc');
    const id = getHosts()[0].id;
    expect(setKey).toHaveBeenCalledWith(id, KEY);
    expect(order).toEqual(['setKey', 'connect']);
    // The text field is emptied once main holds the key.
    expect(within(dialog).getByLabelText('Private key')).toHaveValue('');
  });

  it('takes the host back out when main refuses the key, and connects nothing', async () => {
    const setKey = vi.fn(async () => ({
      ok: false,
      error: 'That is the public key - paste the private one',
    }));
    Object.assign(window.api.hosts, { setKey });
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    const { getHosts } = await import('./hosts-store');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    const dialog = await fillWithKey(user, 'ssh-ed25519 AAAA emmaw@example.com');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/public key/);
    expect(getHosts()).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    // The form stays editable for a second try.
    expect(within(dialog).getByRole('button', { name: 'Add and connect' })).toBeEnabled();
  });

  it('asks for the key when Private key is picked and nothing was pasted', async () => {
    const setKey = vi.fn();
    Object.assign(window.api.hosts, { setKey });
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    const { getHosts } = await import('./hosts-store');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    const dialog = await fillWithKey(user, '');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Paste the private key/);
    expect(setKey).not.toHaveBeenCalled();
    expect(getHosts()).toEqual([]);
  });

  it('sends no key for a host on the ssh setup', async () => {
    const setKey = vi.fn();
    Object.assign(window.api.hosts, { setKey });
    const user = setup();
    const { AddHostDialog } = await import('./add-host-dialog');
    render(<AddHostDialog open onOpenChange={() => {}} />);
    await fill(user, 'Build box', 'emmaw@build-box');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(setKey).not.toHaveBeenCalled();
  });
});
