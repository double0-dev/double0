import type { GitCommit, GitStash } from '@renderer/lib/git/types';

// Stash helpers for the Changes graph. A selected stash rides the existing
// commit-selection pipeline (detail panel, diff loads) as a synthesized
// GitCommit - the stash commit is a real commit, just not decorated.

/** `stash@{N}` - the pill/chip label and git's name for the entry. */
export function stashRefName(stash: GitStash): string {
  return `stash@{${stash.index}}`;
}

/** The selected-commit shape for a stash, so the detail panel and per-file
 * diffs (vs first parent) work unchanged. */
export function stashToCommit(stash: GitStash): GitCommit {
  return {
    sha: stash.sha,
    parents: stash.parents,
    author: stash.author,
    email: stash.email,
    time: stash.time,
    refs: [],
    subject: stash.message,
  };
}

/** The branch a stash was made on, from git's auto message (`WIP on <branch>:
 * …` / `On <branch>: …`); null for fully custom messages. */
export function stashBranch(message: string): string | null {
  const m = /^(?:WIP on|On) ([^:]+):/.exec(message);
  return m ? m[1] : null;
}
