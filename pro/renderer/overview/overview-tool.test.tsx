import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession, Project } from '@renderer/lib/collections';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import type { RailToolContext } from '@renderer/lib/extension/types';
import { GitContext, type GitContextValue } from '../changes/git-context';
import { RailNav } from '@renderer/routes/_app/-components/workspace/rail-nav';
import { stubApi } from '@renderer/test-support';
import { resetOverviewFilter } from './overview-filter';
import { overviewTool } from './overview-tool';

// The Overview as a Pro rail tool:
// registered through the renderer extension the way main.tsx installs it, it
// gets its rail icon and waiting-sessions bubble back, and its rows open
// sessions through the context the chrome hands it.

const OWNER = '00000000-0000-4000-8000-000000000000';
const ACME = {
  id: 'p-acme',
  name: 'acme',
  path: '/work/acme',
  color: null,
  hostId: null,
  linkedProjectId: null,
  sortOrder: 0,
  createdAt: new Date('2026-10-01'),
} as unknown as Project;

let seq = 0;
function session(status: AgentSession['status'], label: string): AgentSession {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    label,
    detail: '',
    agent: 'claude',
    status,
    projectId: ACME.id,
    ownerId: OWNER,
    sortOrder: seq,
    createdAt: new Date('2026-10-01'),
    updatedAt: new Date(Date.now() - seq * 60_000),
  } as AgentSession;
}

function context(sessions: AgentSession[], over: Partial<RailToolContext> = {}): RailToolContext {
  return {
    currentSessionId: null,
    projectId: null,
    projectPath: null,
    openOverlay: null,
    cwd: null,
    sessions,
    projects: [ACME],
    projectOf: () => ACME,
    sessionFolder: () => ACME.path,
    sessionRootLabel: () => null,
    releasedIds: [],
    live: false,
    open: true,
    close: vi.fn(),
    openSession: vi.fn(),
    ...over,
  };
}

const git = {
  status: { files: [], detached: false, upstream: 'origin/main', ahead: 0 },
} as unknown as GitContextValue;

function inTool(ctx: RailToolContext, children: ReactNode) {
  const { Provider } = overviewTool;
  return render(
    <GitContext.Provider value={git}>
      <Provider ctx={ctx}>{children}</Provider>
    </GitContext.Provider>,
  );
}

const rail = (
  <RailNav
    dockPanels={[]}
    openOverlay={null}
    explorerOpen={false}
    bottomPanelOpen={false}
    runningSessions={0}
    projectId={null}
    onToggleDock={() => {}}
    onToggleBottomPanel={() => {}}
  />
);

beforeEach(() => {
  stubApi();
  installRendererExtension({ railTools: [overviewTool] });
});
afterEach(() => {
  resetRendererExtensionForTest();
  resetOverviewFilter();
});

describe('the Overview rail tool', () => {
  it('puts the Overview on the rail with how many sessions wait, in amber', () => {
    // The one number worth opening the Overview for - from any project.
    inTool(
      context([
        session('needs-input', 'Fix auth token refresh'),
        session('needs-input', 'Retry failed webhooks'),
        session('idle', 'Draft release notes'),
      ]),
      rail,
    );
    const badge = within(screen.getByRole('button', { name: 'Overview' })).getByRole('status');
    expect(badge).toHaveTextContent('2');
    expect(badge).toHaveAccessibleName('2 sessions need you');
    expect(badge).toHaveClass('bg-warning');
  });

  it('leaves the Overview icon bare while nothing waits', () => {
    inTool(context([session('active', 'Retry failed webhooks')]), rail);
    const button = screen.getByRole('button', { name: 'Overview' });
    expect(within(button).queryByRole('status')).toBeNull();
  });

  it('closes itself and opens a session a row is clicked for', async () => {
    const target = session('needs-input', 'Fix auth token refresh');
    const ctx = context([target]);
    const { View } = overviewTool;
    inTool(ctx, <View />);
    await userEvent.click(screen.getByText('Fix auth token refresh'));
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.openSession).toHaveBeenCalledWith(target);
  });

  it('stays open when the session lives in another window (it is raised there)', async () => {
    const target = session('needs-input', 'Fix auth token refresh');
    const ctx = context([target], { releasedIds: [target.id] });
    const { View } = overviewTool;
    inTool(ctx, <View />);
    await userEvent.click(screen.getByText('Fix auth token refresh'));
    expect(ctx.close).not.toHaveBeenCalled();
    expect(ctx.openSession).toHaveBeenCalledWith(target);
  });
});
