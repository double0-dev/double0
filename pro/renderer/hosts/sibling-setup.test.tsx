import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import { addHost, getHost, getHosts, removeHost } from './hosts-store';

const platform = vi.hoisted(() => ({ windows: false }));
vi.mock('@renderer/lib/settings/keyboard-shortcuts', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/settings/keyboard-shortcuts')>()),
  get isWindows() {
    return platform.windows;
  },
}));
const { hostProjects } = vi.hoisted(() => ({
  hostProjects: [] as {
    id: string;
    name: string;
    path: string;
    hostId: string | null;
    linkedProjectId?: string | null;
  }[],
}));
vi.mock('@renderer/lib/collections', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/collections')>()),
  projectsCollection: {
    get toArray() {
      return hostProjects;
    },
    get: (id: string) => hostProjects.find((p) => p.id === id),
    insert: (row: {
      id: string;
      name: string;
      path: string;
      hostId: string | null;
      linkedProjectId?: string | null;
    }) => {
      hostProjects.push(row);
    },
    update: (id: string, change: (draft: { linkedProjectId?: string | null }) => void) => {
      const row = hostProjects.find((p) => p.id === id);
      if (row) change(row);
    },
  },
}));
import { SiblingSetup } from './sibling-setup';

const ORIGIN = 'git@github.com:acme/production-pipeline.git';
const LOCAL = '/Users/emmaw/acme';
const HOME = '/home/emmaw';
const CLONED = `${HOME}/src/production-pipeline`;

type CloneAnswer = { path?: string; error?: string; code?: string };

describe('SiblingSetup - getting a repository onto a host', () => {
  let hostId: string;
  let answers: CloneAnswer[];

  const status = (over: Record<string, unknown> = {}) =>
    applyHostStatuses([
      {
        id: hostId,
        state: 'connected',
        message: null,
        details: null,
        facts: { home: HOME } as never,
        since: null,
        caps: [],
        ...over,
      } as never,
    ]);

  function api(folders: { path: string; origin: string | null }[] = []) {
    return stubApi({
      hosts: {
        // The status feed stays the test's own (applyHostStatuses), never main's answer.
        onChanged: vi.fn(() => () => {}),
        statuses: vi.fn(() => new Promise(() => {})),
        readDir: vi.fn(async (_id: string, path: string) => ({
          path: path === '~' ? HOME : path,
          entries: [{ name: 'srv', isDir: true }],
        })),
      },
      projects: {
        scanHost: vi.fn(async () => ({ folders, truncated: false })),
        origins: vi.fn(async () => ({ origins: [] })),
      },
      hostingRepos: {
        onCloneProgress: vi.fn(() => () => {}),
        cancelClone: vi.fn(async () => ({ ok: true })),
        cloneFromProject: vi.fn(async () => answers.shift() ?? { path: CLONED }),
      },
    });
  }

  const renderSetup = (onProject = vi.fn()) => {
    render(
      <SiblingSetup
        hostId={hostId}
        sourceFolder={LOCAL}
        originUrl={ORIGIN}
        onProject={onProject}
      />,
    );
    return onProject;
  };

  beforeEach(() => {
    platform.windows = false;
    hostProjects.length = 0;
    for (const h of getHosts()) removeHost(h.id);
    hostId = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    }).id;
    answers = [];
    status();
  });
  afterEach(async () => {
    cleanup();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    for (const h of getHosts()) removeHost(h.id);
    resetHostStatusesForTest();
    delete (window as { api?: unknown }).api;
  });

  it('looks for a clone by itself, then clones to ~/src/<repo> in one click over ssh', async () => {
    const a = api();
    const user = userEvent.setup();
    const onProject = renderSetup();
    await waitFor(() => expect(a.projects.scanHost).toHaveBeenCalledWith(hostId));
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: LOCAL,
        hostId,
        parent: `${HOME}/src`,
        name: 'production-pipeline',
        transport: 'ssh',
      }),
    );
    await waitFor(() => expect(onProject).toHaveBeenCalled());
    expect(hostProjects).toEqual([expect.objectContaining({ path: CLONED, hostId })]);
  });

  it("offers this computer's keys once the server's own are refused, and clones again once the forward is live", async () => {
    const a = api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }, { path: CLONED }];
    const user = userEvent.setup();
    const onProject = renderSetup();
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    const offer = await screen.findByTestId('sibling-keys-offer');
    // Says what it allows before anything changes.
    expect(offer).toHaveTextContent(
      'Programs running as your account on build-box could use them too during that time.',
    );
    expect(getHost(hostId)?.forwardAgent).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Use my SSH keys and clone' }));
    expect(getHost(hostId)?.forwardAgent).toBe(true);
    expect(await screen.findByText(/Reconnecting build-box/)).toBeTruthy();
    // Nothing is cloned again until the reconnect carries the forward.
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(1);
    act(() => status({ agentForward: 'live' }));
    await waitFor(() => expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onProject).toHaveBeenCalled());
  });

  // Windows cannot forward its agent (a named pipe): no offer that would
  // only end in "is an ssh agent running here?".
  it('offers no key forward on Windows, and says what the server lacks', async () => {
    const a = api();
    platform.windows = true;
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    renderSetup();
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'build-box has no key that can read',
    );
    expect(screen.queryByTestId('sibling-keys-offer')).toBeNull();
    expect(getHost(hostId)?.forwardAgent).toBe(false);
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(1);
  });

  it('keeps the switch off on Not now', async () => {
    api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    renderSetup();
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(screen.queryByTestId('sibling-keys-offer')).toBeNull();
    expect(getHost(hostId)?.forwardAgent).toBe(false);
  });

  it('says so when the server refuses agent forwarding, and clones nothing more', async () => {
    const a = api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    renderSetup();
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Use my SSH keys and clone' }));
    act(() => status({ agentForward: 'refused' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'build-box does not allow agent forwarding',
    );
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(1);
  });

  it('names the account when even forwarded keys are refused - never offers them twice', async () => {
    api();
    for (const h of getHosts()) removeHost(h.id);
    hostId = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: true,
      useInstalledNode: false,
    }).id;
    status({ agentForward: 'live' });
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    renderSetup();
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Neither build-box's keys nor this computer's can read acme/production-pipeline",
    );
    expect(screen.queryByTestId('sibling-keys-offer')).toBeNull();
  });

  /** Clone, get refused, take the offer: the component now waits on the host. */
  async function takeOffer(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      await screen.findByRole('button', { name: 'Clone to ~/src/production-pipeline' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Use my SSH keys and clone' }));
  }

  it('starts nothing once the dialog closed while the host reconnected', async () => {
    const a = api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    const onProject = renderSetup();
    await takeOffer(user);
    cleanup();
    act(() => status({ agentForward: 'live' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(1);
    expect(onProject).not.toHaveBeenCalled();
    expect(hostProjects).toEqual([]);
  });

  it("says at once that this computer has no agent - after the reconnect, not on the old connection's state", async () => {
    const a = api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }];
    const user = userEvent.setup();
    renderSetup();
    await takeOffer(user);
    // Main reports `off` for the connection it is about to drop: still waiting.
    await act(async () => {
      status({ agentForward: 'off' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/Reconnecting build-box/)).toBeTruthy();
    act(() => status({ state: 'connecting', agentForward: 'off' }));
    act(() => status({ agentForward: 'off' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ssh-add -l');
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledTimes(1);
  });

  it('says what is missing and offers one action, with the folder changeable and a way back', async () => {
    const a = api();
    const user = userEvent.setup();
    renderSetup();
    // While it looks, only that is said; then what is missing.
    await waitFor(() =>
      expect(screen.getByTestId('sibling-setup')).toHaveTextContent(
        "acme/production-pipeline isn't on build-box yet.",
      ),
    );
    // One button; the rest are quiet links.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Clone to ~/src/production-pipeline',
      'Change folder',
      'Use existing',
    ]);
    // The picker's Cancel returns to exactly where it was.
    await user.click(screen.getByRole('button', { name: 'Change folder' }));
    expect(await screen.findByTestId('remote-folder-picker')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('remote-folder-picker')).toBeNull();
    expect(screen.getByRole('button', { name: 'Clone to ~/src/production-pipeline' })).toBeTruthy();
    // A picked folder is where the clone goes.
    await user.click(screen.getByRole('button', { name: 'Change folder' }));
    await user.click(await screen.findByRole('button', { name: 'srv' }));
    await waitFor(() => expect(a.hosts.readDir).toHaveBeenLastCalledWith(hostId, `${HOME}/srv`));
    await user.click(screen.getByRole('button', { name: 'Use this folder' }));
    await user.click(screen.getByRole('button', { name: 'Clone to ~/srv/production-pipeline' }));
    expect(a.hostingRepos.cloneFromProject).toHaveBeenCalledWith(
      expect.objectContaining({
        parent: `${HOME}/srv`,
        name: 'production-pipeline',
        transport: 'ssh',
      }),
    );
  });

  it("hides the clone controls while it reconnects with this computer's keys", async () => {
    api();
    answers = [{ error: 'refused', code: 'EREMOTEAUTH' }, { path: CLONED }];
    const user = userEvent.setup();
    renderSetup();
    await takeOffer(user);
    // A second clone started mid-wait would land on "Neither ... keys".
    expect(screen.queryByRole('button', { name: /Clone to/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change folder' })).toBeNull();
  });
});
