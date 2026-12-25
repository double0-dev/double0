import type { GitStatus } from '@renderer/lib/git/types';

/**
 * What a checkout has that its remote does not: uncommitted files and commits
 * not pushed yet. The rail's Changes tab shows the files as its green count and
 * the commits as the same green dot without a number; the repo picker shows both per repo (design:
 * `Label/Changes · Unpushed`). Committing moves work from the first number
 * into the second, so the tab still says something is left to do.
 */
export type RepoGitState = { files: number; unpushed: number };

export const CLEAN_REPO_STATE: RepoGitState = { files: 0, unpushed: 0 };

/**
 * Commits the branch has that its upstream does not. Zero without an upstream:
 * a branch never pushed has PUSH offer Publish already, and every commit on it
 * would otherwise count. Zero on a detached HEAD, which has no branch to push.
 */
export function unpushedCount(
  status: Pick<GitStatus, 'upstream' | 'ahead' | 'detached'> | null | undefined,
): number {
  if (!status || status.detached || !status.upstream) return 0;
  return Math.max(0, status.ahead);
}

export function repoGitState(status: GitStatus | null | undefined): RepoGitState {
  if (!status) return CLEAN_REPO_STATE;
  return { files: status.files.length, unpushed: unpushedCount(status) };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * The Changes tab's tooltip and accessible name: `7 changed files`,
 * `2 commits not pushed`, or both joined with ` · `. Empty when there is
 * nothing to say (the tab then shows no badge at all).
 */
export function repoStateLabel({ files, unpushed }: RepoGitState): string {
  const parts: string[] = [];
  if (files > 0) parts.push(plural(files, 'changed file'));
  if (unpushed > 0) parts.push(`${plural(unpushed, 'commit')} not pushed`);
  return parts.join(' · ');
}
