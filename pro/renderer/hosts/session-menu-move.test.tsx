import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { stubApi } from '@renderer/test-support';

const { projects, openHandover, runtime } = vi.hoisted(() => ({
  projects: [] as { id: string; hostId: string | null }[],
  openHandover: vi.fn(async () => null),
  runtime: { value: null as string | null },
}));
vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: {
    get: (id: string) => ({ id, projectId: 'p1', status: 'idle', runtime: runtime.value }),
  },
  projectsCollection: {
    get toArray() {
      return projects;
    },
  },
}));
vi.mock('./hosts-store', () => ({
  useHosts: () => [{ id: 'h1', label: 'build-box' }],
}));
vi.mock('@renderer/lib/hosts/host-status', () => ({ useHostStatuses: () => ({}) }));
vi.mock('./handover-dialog', () => ({
  openHandoverDialog: openHandover,
}));
vi.mock('@renderer/routes/_app/-components/workspace/open-in-editor-menu', () => ({
  OpenInEditorSubmenu: () => null,
}));

import { SessionMenu } from '@renderer/routes/_app/-components/workspace/session-menu';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { hostsSlot } from './hosts-slot';

// "Move to …" is the remote hosts' (Pro): the menu is
// core, its items come from the hosts slot.
beforeEach(() => installRendererExtension({ railTools: [], hosts: hostsSlot }));
afterEach(() => resetRendererExtensionForTest());

const props = {
  sessionId: '0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f',
  released: false,
  archived: false,
  folderPath: '/Users/emmaw/acme',
  isWorktree: false,
  onOpenInWindow: vi.fn(),
  onBringToWindow: vi.fn(),
  onEdit: vi.fn(),
  onToggleArchive: vi.fn(),
  onDelete: vi.fn(),
};

beforeEach(() => {
  stubApi();
  projects.length = 0;
  runtime.value = null;
  openHandover.mockClear();
});
afterEach(cleanup);

const open = async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  await user.click(screen.getByRole('button', { name: 'Session options' }));
  return user;
};

describe('SessionMenu › Move to', () => {
  it('offers a host with a project and opens the move dialog on a later tick', async () => {
    projects.push({ id: 'p1', hostId: null }, { id: 'p2', hostId: 'h1' });
    render(<SessionMenu {...props} />);
    const user = await open();
    await user.click(await screen.findByRole('menuitem', { name: 'Move to build-box' }));
    await vi.waitFor(() =>
      expect(openHandover).toHaveBeenCalledWith(
        expect.objectContaining({ id: props.sessionId }),
        'h1',
      ),
    );
  });

  // A host with no project for the repo yet is offered too -
  // the dialog offers to clone it there or add a folder.
  it('offers a host with no project from this computer', async () => {
    projects.push({ id: 'p1', hostId: null });
    render(<SessionMenu {...props} />);
    await open();
    expect(await screen.findByRole('menuitem', { name: 'Move to build-box' })).toBeTruthy();
  });

  it('offers nothing from a host when this computer has no project', async () => {
    projects.push({ id: 'p1', hostId: 'h1' });
    render(<SessionMenu {...props} />);
    await open();
    await screen.findByRole('menuitem', { name: 'Edit session' });
    expect(screen.queryByRole('menuitem', { name: /^Move to/ })).toBeNull();
  });

  // Handover stays terminal-only (user decision U7).
  it('never offers an ACP chat session a move', async () => {
    runtime.value = 'acp';
    projects.push({ id: 'p1', hostId: null }, { id: 'p2', hostId: 'h1' });
    render(<SessionMenu {...props} />);
    await open();
    await screen.findByRole('menuitem', { name: 'Edit session' });
    expect(screen.queryByRole('menuitem', { name: /^Move to/ })).toBeNull();
  });

  it('offers this computer from a session on a host', async () => {
    projects.push({ id: 'p1', hostId: 'h1' }, { id: 'p0', hostId: null });
    render(<SessionMenu {...props} />);
    await open();
    expect(await screen.findByRole('menuitem', { name: 'Move to this computer' })).toBeTruthy();
  });
});
