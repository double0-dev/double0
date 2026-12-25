import { useContext, useMemo, type ReactNode } from 'react';
import type { RailToolContext } from '@renderer/lib/extension/types';
import { RepoChoiceContext, useRepoChoice } from '@renderer/lib/git/repo-choice';
import { cn } from '@renderer/lib/utils';
import { usePipelines } from './pipelines-context';
import { PipelinesProvider } from './pipelines-provider';

/** Pipelines' own repo picker's id (lib/git/repo-choice.ts: remembered per folder). */
export const PIPELINES_REPO_TOOL = 'pipelines';

/**
 * The Pipelines tool's provider, mounted by the chrome around the whole
 * workspace (the Pipelines pilot):
 * the feed follows the repo picked in Pipelines' own repo picker (added to
 * the chrome's choices for the picker to read), and only the live chrome
 * talks to main.
 */
export function PipelinesToolProvider({
  ctx,
  children,
}: {
  ctx: RailToolContext;
  children: ReactNode;
}) {
  const repo = useRepoChoice(ctx.cwd, PIPELINES_REPO_TOOL, ctx.projectPath);
  const parent = useContext(RepoChoiceContext);
  const choices = useMemo(() => ({ ...parent, [PIPELINES_REPO_TOOL]: repo }), [parent, repo]);
  return (
    <RepoChoiceContext.Provider value={choices}>
      <PipelinesProvider cwd={repo.cwd} active={ctx.live}>
        {children}
      </PipelinesProvider>
    </RepoChoiceContext.Provider>
  );
}

/**
 * Activity dot on the rail's Pipelines tab:
 * a run in flight shows the pulsing accent dot; otherwise
 * a red dot when the NEWEST pipeline failed - an old failure buried in the
 * history shouldn't nag forever.
 */
export function PipelinesRailBadge() {
  const { snapshot } = usePipelines();
  const pipelines = snapshot?.pipelines ?? [];
  const running = pipelines.some((p) => p.status === 'running' || p.status === 'pending');
  const failed = !running && pipelines[0]?.status === 'failed';
  if (!running && !failed) return null;
  return (
    <span
      role="status"
      aria-label={running ? 'Pipeline running' : 'Latest pipeline failed'}
      title={running ? 'A pipeline is running' : 'The latest pipeline failed'}
      className={cn(
        'absolute right-[5px] top-[5px] size-2 rounded-full ring-2 ring-surface',
        running ? 'animate-pulse bg-primary' : 'bg-destructive',
      )}
    />
  );
}
