import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import type { HostsSlot } from '@renderer/lib/extension/types';
import { resetStartFreshForTest } from '@renderer/lib/start-fresh';
import { AppSurfaces } from './app-surfaces';

/**
 * The app layout's parts fail on their own (components/slot-boundary.tsx).
 * Before, any render throw anywhere in the window reached the router's
 * default error screen, which replaced everything: a
 * status bar item that kept a reply of the wrong shape took every window
 * down at launch (2026-11-18).
 */

const failing = { workspace: false };
vi.mock('@renderer/routes/_app/-components/workspace/workspace', () => ({
  WorkspaceHost: () => {
    if (failing.workspace) throw new Error('workspace broke');
    return <div data-testid="workspace">workspace</div>;
  },
}));
vi.mock('@renderer/routes/_app/-components/search-everywhere/search-everywhere', () => ({
  SearchEverywhere: () => <div data-testid="search">search</div>,
}));
vi.mock('@renderer/routes/_app/-components/new-project-host', () => ({
  NewProjectHost: () => <div data-testid="new-project">new project</div>,
}));

const USER = { id: '00000000-0000-4000-8000-000000000000', email: 'emmaw@example.com' };
const Throws = (): never => {
  throw new Error('slot broke');
};

function install(slots: { dialogs?: () => React.JSX.Element }) {
  installRendererExtension({
    railTools: [],
    hosts: slots.dialogs ? ({ AppDialogs: slots.dialogs } as unknown as HostsSlot) : undefined,
  });
}

let quiet: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  failing.workspace = false;
  resetStartFreshForTest();
  quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  resetRendererExtensionForTest();
  quiet.mockRestore();
  window.sessionStorage.clear();
});

describe('the app layout parts', () => {
  it('drops a failing extension dialog and keeps every sibling', () => {
    install({ dialogs: Throws });
    render(<AppSurfaces user={USER} />);
    expect(screen.getByTestId('workspace')).toBeInTheDocument();
    expect(screen.getByTestId('search')).toBeInTheDocument();
    expect(screen.getByTestId('new-project')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a usable error screen, with its message, for a failing workspace', () => {
    failing.workspace = true;
    install({});
    render(<AppSurfaces user={USER} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Something went wrong');
    // "Write to us with the message above" - the message is there.
    expect(alert).toHaveTextContent('workspace broke');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.getByTestId('search')).toBeInTheDocument();
  });
});
