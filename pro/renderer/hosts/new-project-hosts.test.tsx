import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { hostsSlot } from './hosts-slot';
import { addHost, getHosts, removeHost } from './hosts-store';

vi.mock('@tanstack/react-db', async (orig) => ({
  ...(await orig<typeof import('@tanstack/react-db')>()),
  useLiveQuery: () => ({ data: [] }),
}));
// The host's folder picker lists over ssh; here it hands back one folder.
vi.mock('./remote-folder-picker', () => ({
  RemoteFolderPicker: ({ onPick }: { onPick: (path: string) => void }) => (
    <button type="button" onClick={() => onPick('/home/emmaw/src/acme')}>
      Pick acme
    </button>
  ),
}));
import { NewProjectDialog } from '@renderer/routes/_app/-components/new-project-dialog';

/** Radix blanks body pointer-events while the dialog is open. */
const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

const nameField = () => screen.getByLabelText('Project name') as HTMLInputElement;

// The remote hosts are Pro: the
// dialog is core, its host pieces come from the hosts slot, registered here
// as the app registers it.
beforeEach(() => installRendererExtension({ railTools: [], hosts: hostsSlot }));
afterEach(() => resetRendererExtensionForTest());

describe('NewProjectDialog - the name follows the picked folder', () => {
  beforeEach(() => {
    stubApi({ selectDirectory: vi.fn(async () => '/Users/emmaw/Code/production-pipeline') });
  });
  afterEach(() => {
    for (const h of getHosts()) removeHost(h.id);
  });

  it('fills the name from a folder picked on this computer', async () => {
    const user = setup();
    render(<NewProjectDialog open onOpenChange={() => {}} onCreate={() => {}} />);
    await user.click(screen.getByRole('button', { name: /Browse/ }));
    expect(nameField().value).toBe('production-pipeline');
  });

  /** The bug: a host pick left the name empty, so Create stayed disabled. */
  it('fills the name from a folder picked on a host, as on this computer', async () => {
    const user = setup();
    const host = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    });
    const onCreate = vi.fn();
    render(
      <NewProjectDialog open onOpenChange={() => {}} onCreate={onCreate} initialHostId={host.id} />,
    );
    await user.click(screen.getByRole('button', { name: /Browse/ }));
    await user.click(screen.getByRole('button', { name: 'Pick acme' }));
    expect(nameField().value).toBe('acme');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'acme', path: '/home/emmaw/src/acme', hostId: host.id }),
    );
  });

  it('never overwrites a name the user typed', async () => {
    const user = setup();
    render(<NewProjectDialog open onOpenChange={() => {}} onCreate={() => {}} />);
    await user.click(nameField());
    await user.paste('pipeline-v2');
    await user.click(screen.getByRole('button', { name: /Browse/ }));
    expect(nameField().value).toBe('pipeline-v2');
  });
});
