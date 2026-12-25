import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RailNav } from '@renderer/routes/_app/-components/workspace/rail-nav';
import { GitContext, type GitStatusValue } from '@renderer/lib/git/context';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { changesTool } from './changes-slot';

/**
 * The rail's Changes tab (Pro):
 * its changed-file bubble and unpushed dot, read off core's git status
 * context. An app without extensions shows no Changes tab (rail-nav.test.tsx).
 */

beforeEach(() => installRendererExtension({ railTools: [changesTool] }));
afterEach(() => resetRendererExtensionForTest());

/** A git context carrying `n` changed files and `ahead` commits its upstream
 * lacks - the badge only reads those. */
function gitWith(
  changedFiles: number,
  ahead = 0,
  upstream: string | null = 'origin/main',
): GitStatusValue {
  return {
    status: {
      files: Array.from({ length: changedFiles }, (_, i) => ({ path: `f${i}.ts` })),
      detached: false,
      upstream,
      ahead,
    },
  } as unknown as GitStatusValue;
}

function renderRail({
  runningSessions = 0,
  changedFiles = 0,
  ahead = 0,
  upstream = 'origin/main' as string | null,
}: {
  runningSessions?: number;
  changedFiles?: number;
  ahead?: number;
  upstream?: string | null;
} = {}) {
  return render(
    <GitContext.Provider value={gitWith(changedFiles, ahead, upstream)}>
      <RailNav
        dockPanels={[]}
        openOverlay={null}
        explorerOpen={false}
        bottomPanelOpen={false}
        runningSessions={runningSessions}
        projectId={null}
        onToggleDock={() => {}}
        onToggleBottomPanel={() => {}}
      />
    </GitContext.Provider>,
  );
}

/** The count bubble inside a rail tab, or null when the tab shows none. */
function badgeOf(tab: string): HTMLElement | null {
  const button = screen.getByRole('button', { name: tab });
  return within(button).queryByRole('status');
}

describe('the Changes tab count', () => {
  it('keeps the changed-file count on the Changes tab', () => {
    renderRail({ runningSessions: 2, changedFiles: 7 });
    expect(badgeOf('Changes')).toHaveTextContent('7');
    expect(badgeOf('Changes')).toHaveAccessibleName('7 changed files');
  });

  it('hides the Changes bubble on a clean tree while sessions still run', () => {
    // The two counts are independent: a busy agent must not imply a dirty repo.
    renderRail({ runningSessions: 2, changedFiles: 0 });
    expect(badgeOf('Changes')).toBeNull();
    expect(badgeOf('Sessions')).toHaveTextContent('2');
  });
});

describe('the Changes tab with commits not pushed', () => {
  /** The unpushed dot on the Changes tab, or null. */
  const dotOf = () =>
    screen.getByRole('button', { name: 'Changes' }).querySelector('[data-rail-unpushed]');

  it('keeps a dot after the files are committed, until they are pushed', () => {
    // The bug this answers: stage + commit emptied the count and the tab
    // looked done while the work was still only on this machine.
    renderRail({ changedFiles: 0, ahead: 2 });
    expect(dotOf()).not.toBeNull();
    // No count bubble on a clean tree: the dot is the status itself.
    expect(badgeOf('Changes')).toHaveAccessibleName('2 commits not pushed');
    expect(badgeOf('Changes')).toHaveTextContent(/^$/);
  });

  it('shows only the count while files are changed, never the dot beside it', () => {
    // One mark at a time (decided 2026-09-25): the count is what to act
    // on first; its tooltip still names the commits waiting behind it.
    renderRail({ changedFiles: 7, ahead: 2 });
    expect(dotOf()).toBeNull();
    expect(badgeOf('Changes')).toHaveTextContent('7');
    expect(badgeOf('Changes')).toHaveAccessibleName('7 changed files · 2 commits not pushed');
  });

  it('shows no dot once pushed, or on a branch with no upstream', () => {
    const { unmount } = renderRail({ changedFiles: 3, ahead: 0 });
    expect(dotOf()).toBeNull();
    unmount();
    renderRail({ changedFiles: 0, ahead: 4, upstream: null });
    expect(dotOf()).toBeNull();
    expect(badgeOf('Changes')).toBeNull();
  });
});
