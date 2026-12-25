import { useEffect, useState } from 'react';
import { describeRoot } from '@renderer/lib/session/root';
import { sanitizeWorktreeName } from '@renderer/lib/git/branch-name';

/**
 * The "Create a git worktree for the session" tick on a task card (design
 * `Label/Tasks · Worktree option`).
 *
 * A card's session either gets an isolated worktree + branch cut from the repo
 * containing its working folder, or runs the agent straight in that folder on
 * whatever branch is checked out there. The hint under the label reports the
 * consequence of the current choice rather than repeating the label, so the
 * three states read differently at a glance:
 *
 * - ticked      → the path the worktree will land at
 * - unticked    → the folder the session will run in instead
 * - unavailable → why the choice can't be made (no repo to branch from)
 *
 * Kept free of React state so the wording is testable on its own.
 */
export type WorktreeChoice = {
  /** Mono hint shown under the label, on its own line so a long path truncates instead of wrapping the label. */
  hint: string;
  /** True when there is no repo to branch from - the tick reads off and locked. */
  disabled: boolean;
};

export function describeWorktreeChoice(input: {
  /** The task's stored preference. */
  checked: boolean;
  /**
   * Whether the working folder sits inside a git repo; `null` while the probe is
   * still running, which reads as "assume yes" so the row doesn't flash a
   * "not a git repository" hint on every open.
   */
  inRepo: boolean | null;
  /** The task title - what the branch and worktree folder are named after. */
  title: string;
  /** The task's working folder; null = the project root. */
  path: string | null;
  projectPath: string | null;
}): WorktreeChoice {
  if (input.inRepo === false) return { hint: 'not a git repository', disabled: true };

  if (input.checked) {
    const branch = sanitizeWorktreeName(input.title.trim());
    // launchSession refuses a name with nothing ref-safe left in it; say so here
    // rather than letting the user find out from an error dialog at launch.
    return branch
      ? { hint: `.worktree/${branch}`, disabled: false }
      : { hint: 'name the task to name the branch', disabled: false };
  }

  const { prefix, leaf } = describeRoot(input.path, input.projectPath);
  const folder = `${prefix}${leaf}`;
  return { hint: folder ? `runs in ${folder}` : 'runs in the working folder', disabled: false };
}

/**
 * The "Create a branch for the session" tick shown under the worktree one
 * while the worktree is off: the
 * session still runs in the working folder, but first switches it to a new
 * branch named like a worktree branch would be. The two are never on together
 * - a worktree always brings its own branch - so callers show this row only
 * while the worktree is unticked.
 *
 * - ticked      → the branch it will create
 * - unticked    → that the folder keeps its checked-out branch
 * - unavailable → no repo to branch in (same probe as the worktree tick)
 */
export function describeBranchChoice(input: {
  checked: boolean;
  inRepo: boolean | null;
  /** The task title - what the branch is named after. */
  title: string;
}): WorktreeChoice {
  if (input.inRepo === false) return { hint: 'not a git repository', disabled: true };
  if (!input.checked) return { hint: 'stays on the checked-out branch', disabled: false };
  const branch = sanitizeWorktreeName(input.title.trim());
  return branch
    ? { hint: `new branch ${branch}`, disabled: false }
    : { hint: 'name the task to name the branch', disabled: false };
}

/**
 * Whether `path` sits inside a git repository (anywhere under one - not
 * necessarily its root, which is the narrower question the "own repo" badge
 * asks). `null` until the probe answers, so callers can tell "no" from
 * "not known yet".
 */
export function useInRepo(path: string | null): boolean | null {
  const [inRepo, setInRepo] = useState<boolean | null>(null);
  useEffect(() => {
    if (!path) {
      setInRepo(null);
      return;
    }
    let live = true;
    setInRepo(null);
    // Chained through the call too: without a git bridge there is nothing to
    // probe, and the row stays in its optimistic "assume yes" state.
    void window.api?.git?.repoRoot?.(path)?.then((res) => {
      if (live) setInRepo(Boolean(res?.root));
    });
    return () => {
      live = false;
    };
  }, [path]);
  return inRepo;
}
