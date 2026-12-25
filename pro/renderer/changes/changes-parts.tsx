import { useMemo, type ReactNode } from 'react';
import type { GitProviderProps, RailToolContext } from '@renderer/lib/extension/types';
import { useGit as useGitStatus } from '@renderer/lib/git/context';
import { CloneRepoContext, type CloneRepoTarget } from './clone-repo';
import { repoGitState, repoStateLabel } from './repo-state';
import { RailCountBadge } from '@renderer/routes/_app/-components/workspace/rail-nav';
import { GitProvider } from './git-provider';
import { MergeRequestsProvider } from './merge-requests-provider';

/**
 * The app's git provider (`RendererExtension.git.Provider`): the
 * Changes tool's full client, with the merge requests it lists beside it.
 * It fills core's status context too, so the explorer, the editor gutter and
 * the repo picker read the same status.
 */
export function ChangesGitProvider({
  cwd,
  projectId,
  active,
  openOverlay,
  children,
}: GitProviderProps) {
  const changesOpen = openOverlay === 'changes';
  return (
    <GitProvider cwd={cwd} projectId={projectId} active={active} changesOpen={changesOpen}>
      <MergeRequestsProvider active={active} changesOpen={changesOpen}>
        {children}
      </MergeRequestsProvider>
    </GitProvider>
  );
}

/** Where the Changes empty state's Clone button may land a clone;
 * none without a project folder. */
export function ChangesToolProvider({
  ctx,
  children,
}: {
  ctx: RailToolContext;
  children: ReactNode;
}) {
  const project = ctx.projects.find((p) => p.id === ctx.projectId);
  const session = ctx.sessions.find((s) => s.id === ctx.currentSessionId);
  const cloneTarget = useMemo<CloneRepoTarget | null>(
    () =>
      project?.path && ctx.cwd
        ? {
            projectId: project.id,
            projectFolder: project.path,
            folder: ctx.cwd,
            worktree: !!session?.worktreePath,
            hostId: project.hostId ?? null,
          }
        : null,
    [project?.id, project?.path, project?.hostId, ctx.cwd, session?.worktreePath],
  );
  return <CloneRepoContext.Provider value={cloneTarget}>{children}</CloneRepoContext.Provider>;
}

/**
 * The rail's Changes tab: the changed-file count bubble, or - once the tree is
 * clean - the bubble's green without a number, a dot in its corner, while the
 * branch has commits its upstream does not.
 * Committing empties the count, and the dot then says the work is still only
 * on this machine. Never both (decided 2026-09-25): while files are
 * changed the count is the one thing to act on, and its tooltip still names
 * the commits (`7 changed files · 2 commits not pushed`).
 */
export function ChangesRailBadge() {
  const { status } = useGitStatus();
  const state = repoGitState(status);
  const label = repoStateLabel(state);
  if (state.files > 0) return <RailCountBadge count={state.files} label={label} />;
  if (state.unpushed === 0) return null;
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      data-rail-unpushed=""
      className="absolute left-[25px] top-[3px] size-2 rounded-full bg-primary ring-[1.5px] ring-surface"
    />
  );
}
