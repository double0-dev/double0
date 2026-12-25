/**
 * Which history actions the graph's commit menu offers for a commit, kept out
 * of the component so the rules are testable
 *.
 *
 * - Cherry-pick shows only for a commit HEAD does not contain - picking one it
 *   already has would be empty.
 * - Revert shows only for a commit HEAD contains - reverting anything else
 *   undoes a change the branch never had.
 * - Reset ‹branch› to here… shows for every commit but HEAD itself, and only
 *   on a branch (a detached HEAD has nothing to move).
 * - All of them switch off while an operation is paused (a merge, rebase,
 *   cherry-pick or revert waiting for its commit) or another action runs.
 */

import type { GitCommit, GitOperation, GitStatus } from '@renderer/lib/git/types';

/**
 * The shas HEAD contains among the loaded commits: a walk from `headSha` over
 * first and later parents. The log is a date-ordered window, so an ancestor
 * below the window is simply not in the set - it has no row to open a menu on.
 */
export function headAncestry(commits: readonly GitCommit[], headSha: string | null): Set<string> {
  const reached = new Set<string>();
  if (!headSha) return reached;
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const stack = [headSha];
  while (stack.length > 0) {
    const sha = stack.pop() as string;
    if (reached.has(sha)) continue;
    const commit = bySha.get(sha);
    if (!commit) continue;
    reached.add(sha);
    for (const p of commit.parents) if (!reached.has(p)) stack.push(p);
  }
  return reached;
}

/** How many loaded commits HEAD contains that `targetSha` does not - what a
 * reset to the target takes off the branch. */
export function commitsLeaving(
  commits: readonly GitCommit[],
  headSha: string | null,
  targetSha: string,
): number {
  const fromHead = headAncestry(commits, headSha);
  const kept = headAncestry(commits, targetSha);
  let n = 0;
  for (const sha of fromHead) if (!kept.has(sha)) n++;
  return n;
}

export type CommitMenuActions = {
  cherryPick: boolean;
  revert: boolean;
  reset: boolean;
  /** Why every history action is off right now; null = they are live. */
  blocked: string | null;
};

const OPERATION_LABEL: Record<GitOperation, string> = {
  merge: 'merge',
  rebase: 'rebase',
  'cherry-pick': 'cherry-pick',
  revert: 'revert',
};

export function commitMenuActions(
  commit: GitCommit,
  ctx: {
    headSha: string | null;
    /** From `headAncestry`. */
    ancestry: ReadonlySet<string>;
    status: GitStatus | null;
    busy: boolean;
    /**
     * Git's own answer (`git:containsCommit`) for when the loaded history
     * does not reach HEAD - a graph scoped to a branch HEAD is not on.
     * `null` = still asking: neither Cherry-pick nor Revert shows yet.
     * Omitted = the ancestry walk decides.
     */
    contained?: boolean | null;
  },
): CommitMenuActions {
  const known = ctx.contained === undefined ? ctx.ancestry.has(commit.sha) : ctx.contained;
  const contained = known === true;
  const onBranch = !!ctx.status?.repo && !ctx.status.detached && !!ctx.status.branch;
  const operation = ctx.status?.operation ?? null;
  const blocked = operation
    ? `Finish or abort the ${OPERATION_LABEL[operation]} first`
    : ctx.busy
      ? 'Another git action is running'
      : null;
  return {
    cherryPick: ctx.headSha != null && known === false,
    revert: contained,
    reset: onBranch && commit.sha !== ctx.headSha,
    blocked,
  };
}

/** The button + title words for an operation paused on the commit panel. */
export function continueLabel(operation: GitOperation | null | undefined): string | null {
  switch (operation) {
    case 'cherry-pick':
      return 'Continue cherry-pick';
    case 'revert':
      return 'Continue revert';
    case 'merge':
      return 'Commit merge';
    default:
      return null;
  }
}

/** The conflict banner's lead words for the operation that stopped. */
export function stoppedLabel(operation: GitOperation | null | undefined): string | null {
  switch (operation) {
    case 'cherry-pick':
      return 'Cherry-pick stopped';
    case 'revert':
      return 'Revert stopped';
    case 'rebase':
      return 'Rebase stopped';
    default:
      return null;
  }
}

/** `N commits leave it.` for the Reset dialog: the commits between the
 * target and HEAD that the branch stops containing (null = unknown). */
export function resetLeaving(count: number | null): string {
  if (count == null || count <= 0) return '';
  return count === 1 ? ' 1 commit leaves it.' : ` ${count} commits leave it.`;
}
