import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoGroup } from './clone-repo';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import { addHost, getHosts, removeHost } from '../hosts/hosts-store';
import { stubApi } from '@renderer/test-support';
import { CloneRepoDialog } from './clone-repo-dialog';

/**
 * The Clone dialog's "On" picker: with a host the
 * folder is checked and browsed ON the host, the clone carries the host and
 * its transport (SSH by default) - and still never a URL.
 */

const GROUPS: RepoGroup[] = [
  {
    owner: 'acme',
    personal: false,
    repos: [
      {
        provider: 'github',
        repoPath: 'acme/production-pipeline',
        folderName: 'production-pipeline',
        displayName: 'production-pipeline',
        owner: 'acme',
        description: null,
        private: false,
        archived: false,
        webUrl: null,
        updatedAt: null,
      },
    ],
  },
];

const HOME = '/home/emmaw';
let hostId: string;
let api: ReturnType<typeof stubber>;

function stubber() {
  return stubApi({
    hostingRepos: {
      list: vi.fn(async () => ({ groups: GROUPS, login: 'emmaw' })),
      target: vi.fn(async (parent: string, name: string | null, into: boolean) => ({
        target: into ? parent : `${parent}/${name}`,
        state: 'missing' as const,
        parentState: 'missing' as const,
      })),
      clone: vi.fn(
        async (req: { parent: string; name: string | null }): Promise<Record<string, unknown>> => ({
          path: `${req.parent}/${req.name}`,
        }),
      ),
      cancelClone: vi.fn(async () => ({ ok: true })),
      onCloneProgress: vi.fn(() => () => {}),
    },
    hosts: {
      // The status feed starts on first subscribe: keep the statuses applied here.
      onChanged: vi.fn(() => () => {}),
      statuses: vi.fn(() => new Promise(() => {})),
      readDir: vi.fn(async (_h: string, path: string) => ({
        path: path === '~' ? HOME : path,
        entries: [{ name: 'work', isDir: true }],
      })),
    },
    selectDirectory: vi.fn(async () => null),
  });
}

const status = (state: 'connected' | 'unreachable') =>
  applyHostStatuses([
    {
      id: hostId,
      state,
      message: null,
      details: null,
      facts: { home: HOME } as never,
      since: null,
    } as never,
  ]);

beforeEach(() => {
  for (const h of getHosts()) removeHost(h.id);
  hostId = addHost({
    label: 'build-box',
    target: 'emmaw@build-box',
    port: null,
    forwardAgent: false,
    useInstalledNode: false,
  }).id;
  status('connected');
  api = stubber();
});

afterEach(async () => {
  cleanup();
  for (const h of getHosts()) removeHost(h.id);
  resetHostStatusesForTest();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

function open(onCloned = vi.fn(), defaultHostId: string | null = null) {
  render(
    <CloneRepoDialog
      open
      onOpenChange={() => {}}
      providers={['github']}
      defaultFolder="/Users/emmaw/code"
      defaultHostId={defaultHostId}
      onCloned={onCloned}
    />,
  );
  return onCloned;
}

describe('CloneRepoDialog › On', () => {
  it('clones onto the host over ssh: the folder is the host’s, checked there', async () => {
    const onCloned = open();
    const u = user();
    await u.click(await screen.findByRole('option', { name: /production-pipeline/ }));
    await u.click(screen.getByRole('radio', { name: 'build-box' }));
    expect(screen.getByDisplayValue(`${HOME}/src`)).toBeTruthy();
    await waitFor(() =>
      expect(api.hostingRepos.target).toHaveBeenLastCalledWith(
        `${HOME}/src`,
        'production-pipeline',
        false,
        hostId,
      ),
    );
    expect(screen.getByRole('radio', { name: 'SSH' })).toHaveAttribute('aria-checked', 'true');
    await u.click(screen.getByRole('button', { name: 'Clone' }));
    await waitFor(() => expect(onCloned).toHaveBeenCalled());
    expect(api.hostingRepos.clone).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'github',
        repoPath: 'acme/production-pipeline',
        parent: `${HOME}/src`,
        hostId,
        transport: 'ssh',
      }),
    );
    // Never a URL.
    expect(JSON.stringify(api.hostingRepos.clone.mock.calls)).not.toMatch(/git@|https?:/);
    expect(onCloned).toHaveBeenCalledWith(`${HOME}/src/production-pipeline`, hostId);
  });

  it('browses the host with the remote folder picker and takes https when asked', async () => {
    open();
    const u = user();
    await u.click(await screen.findByRole('option', { name: /production-pipeline/ }));
    await u.click(screen.getByRole('radio', { name: 'build-box' }));
    await u.click(screen.getByRole('button', { name: /Browse/ }));
    expect(api.selectDirectory).not.toHaveBeenCalled();
    await screen.findByTestId('remote-folder-picker');
    expect(api.hosts.readDir).toHaveBeenCalledWith(hostId, '~');
    await u.click(await screen.findByRole('button', { name: 'Use this folder' }));
    expect(screen.getByDisplayValue(HOME)).toBeTruthy();
    await u.click(screen.getByRole('radio', { name: 'HTTPS' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clone' })).toBeEnabled());
    await u.click(screen.getByRole('button', { name: 'Clone' }));
    await waitFor(() =>
      expect(api.hostingRepos.clone).toHaveBeenCalledWith(
        expect.objectContaining({ parent: HOME, transport: 'https' }),
      ),
    );
  });

  it("says when the host's credentials were refused", async () => {
    api.hostingRepos.clone.mockResolvedValueOnce({
      error:
        "build-box's credentials were refused - turn on Forward SSH agent for build-box, or add a key there.",
      code: 'EREMOTEAUTH',
    });
    const onCloned = open(vi.fn(), hostId);
    const u = user();
    await u.click(await screen.findByRole('option', { name: /production-pipeline/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clone' })).toBeEnabled());
    await u.click(screen.getByRole('button', { name: 'Clone' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /credentials were refused - turn on Forward SSH agent for build-box/,
    );
    expect(onCloned).not.toHaveBeenCalled();
  });

  it('keeps Clone off for a host that is away', async () => {
    status('unreachable');
    open(vi.fn(), hostId);
    const u = user();
    await u.click(await screen.findByRole('option', { name: /production-pipeline/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('build-box is unreachable');
    expect(screen.getByRole('button', { name: 'Clone' })).toBeDisabled();
  });

  it('clones on this computer without a host or transport', async () => {
    open();
    const u = user();
    await u.click(await screen.findByRole('option', { name: /production-pipeline/ }));
    await waitFor(() => expect(api.hostingRepos.target).toHaveBeenCalled());
    await u.click(screen.getByRole('button', { name: 'Clone' }));
    await waitFor(() => expect(api.hostingRepos.clone).toHaveBeenCalled());
    const req = api.hostingRepos.clone.mock.calls[0][0] as Record<string, unknown>;
    expect(req).not.toHaveProperty('hostId');
    expect(req).not.toHaveProperty('transport');
  });
});
