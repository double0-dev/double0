import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GitContextValue } from '../changes/git-context';
import { stubApi } from '@renderer/test-support';
import type { PipelinesContextValue } from './pipelines-context';

// The Pipelines rail tab (a Pro rail
// tool) keeps core's capability gate: registered, it shows only while the
// project - or one of its repos - has Pipelines ticked.

const gitWith = (changedFiles: number): GitContextValue =>
  ({
    status: {
      files: Array.from({ length: changedFiles }, (_, i) => ({ path: `f${i}.ts` })),
      detached: false,
      upstream: 'origin/main',
      ahead: 0,
    },
  }) as unknown as GitContextValue;

describe('the Pipelines tab in a folder-of-repos project', () => {
  // `acme/` holds `api` and `web`, both on GitHub. The project has no remote
  // of its own, so the tab follows its repos: on while any has Pipelines on.
  const repo = (name: string, pipelines: boolean) => ({
    name,
    path: `/Users/emmaw/code/acme/${name}`,
    scopeKey: `p-acme/${name}`,
    provider: 'github' as const,
    remoteLabel: 'github.com/acme',
    remotePath: `github.com/acme/${name}`,
    capabilities: { git: true, pipelines },
  });

  async function renderFor(api: boolean, web: boolean) {
    const github = {
      connected: true,
      login: 'emmaw',
      name: 'Emma Wilson',
      avatarUrl: null,
      sshKey: null,
      capabilities: { git: true, pipelines: true },
      identity: null,
      tokenUnreadable: false,
      preferences: { capabilities: { git: true, pipelines: true }, projects: {}, identity: null },
    };
    stubApi({
      integrations: {
        getAll: vi.fn(async () => ({
          states: { github, gitlab: { ...github, connected: false } },
          scopes: [
            {
              projectId: 'p-acme',
              provider: null,
              remoteLabel: null,
              remotePath: null,
              capabilities: { git: true, pipelines: true },
              repos: [repo('api', api), repo('web', web)],
            },
          ],
        })),
        onChanged: vi.fn(() => () => {}),
      },
    });
    // The integrations store caches its first load at module level.
    vi.resetModules();
    // A fresh module graph has a fresh (empty) registry: install the tool the
    // way main.tsx does before the rail reads it.
    const { installRendererExtension } = await import('@renderer/lib/extension/registry');
    const { pipelinesTool } = await import('./pipelines-tool');
    // The connected accounts decide whether the tab exists (integrations slot).
    const { integrationsSlot, useProRailToolAvailability } = await import('../integrations/slot');
    installRendererExtension({
      railTools: [pipelinesTool],
      integrations: integrationsSlot,
      useRailToolAvailability: useProRailToolAvailability,
    });
    const { RailNav: FreshRail } =
      await import('@renderer/routes/_app/-components/workspace/rail-nav');
    const { GitContext: FreshGit } = await import('../changes/git-context');
    const { PipelinesContext } = await import('./pipelines-context');
    // Only the tab's status dot reads the feed: an empty one keeps it bare.
    const feed = { snapshot: null } as unknown as PipelinesContextValue;
    render(
      <FreshGit.Provider value={gitWith(0)}>
        <PipelinesContext.Provider value={feed}>
          <FreshRail
            dockPanels={[]}
            openOverlay={null}
            explorerOpen={false}
            bottomPanelOpen={false}
            runningSessions={0}
            projectId="p-acme"
            onToggleDock={() => {}}
            onToggleBottomPanel={() => {}}
          />
        </PipelinesContext.Provider>
      </FreshGit.Provider>,
    );
    // Wait for the store's first load (the Sessions tab is always there).
    await screen.findByRole('button', { name: 'Sessions' });
    await new Promise((r) => setTimeout(r, 0));
  }

  it('shows it while any repo has Pipelines on', async () => {
    await renderFor(false, true);
    expect(await screen.findByRole('button', { name: 'Pipelines' })).toBeTruthy();
  });

  it('hides it when no repo of the project has Pipelines on', async () => {
    // The parent has no remote: without a repo that qualifies, no tab.
    await renderFor(false, false);
    expect(screen.queryByRole('button', { name: 'Pipelines' })).toBeNull();
  });
});
