/**
 * The Changes dock's MERGE REQUESTS section and MR panel, as data: the
 * provider's words (merge request / pull request, `!` / `#`), the row's chip
 * and status glyph, and the provider's "new merge request" page. Pure, so the rules are testable
 *
 *.
 */

import type {
  MergeRequest,
  MergeRequestsContext,
  PipelineState,
} from '../../main/merge-requests/model';

import type { MergeDetail, MergeMethod } from '../../main/merge-requests/merge';

export type { MergeRequest, MergeRequestsContext, PipelineState, MergeDetail, MergeMethod };

/**
 * A merge method as each provider names it. GitLab's method is the project's
 * own (merge commit, fast-forward or rebase): its plain merge is just "Merge".
 */
export function mergeMethodLabel(m: MergeMethod, provider: 'github' | 'gitlab' | null): string {
  if (m === 'squash') return 'Squash and merge';
  if (m === 'rebase') return 'Rebase and merge';
  return provider === 'gitlab' ? 'Merge' : 'Create a merge commit';
}

export type ProviderWords = {
  /** Section header: MERGE REQUESTS / PULL REQUESTS. */
  section: string;
  /** Panel header: MERGE REQUEST / PULL REQUEST. */
  panel: string;
  /** Prose noun: merge request / pull request. */
  noun: string;
  /** `!` (GitLab) / `#` (GitHub). */
  sigil: string;
  /** Open on GitLab / Open on GitHub. */
  openOn: string;
  /** New merge request / New pull request (the branch menu item). */
  newItem: string;
};

export function providerWords(provider: MergeRequestsContext['provider']): ProviderWords {
  if (provider === 'github') {
    return {
      section: 'PULL REQUESTS',
      panel: 'PULL REQUEST',
      noun: 'pull request',
      sigil: '#',
      openOn: 'Open on GitHub',
      newItem: 'New pull request',
    };
  }
  return {
    section: 'MERGE REQUESTS',
    panel: 'MERGE REQUEST',
    noun: 'merge request',
    sigil: '!',
    openOn: 'Open on GitLab',
    newItem: 'New merge request',
  };
}

export type RowChip = { label: string; tone: 'muted' | 'success' | 'destructive' } | null;

/** Draft wins, then the review verdict; an undecided open MR has no chip. */
export function rowChip(mr: MergeRequest): RowChip {
  if (mr.draft) return { label: 'Draft', tone: 'muted' };
  if (mr.review === 'changes-requested') return { label: 'Changes requested', tone: 'destructive' };
  if (mr.review === 'approved') return { label: 'Approved', tone: 'success' };
  return null;
}

export type PipelineGlyph = {
  icon: 'circle-check' | 'circle-x' | 'loader-circle' | 'circle-dashed' | 'circle-slash';
  tone: 'success' | 'destructive' | 'warning' | 'muted';
  label: string;
};

export function pipelineGlyph(state: PipelineState): PipelineGlyph {
  switch (state) {
    case 'passed':
      return { icon: 'circle-check', tone: 'success', label: 'passed' };
    case 'failed':
      return { icon: 'circle-x', tone: 'destructive', label: 'failed' };
    case 'running':
      return { icon: 'loader-circle', tone: 'warning', label: 'running' };
    case 'pending':
      return { icon: 'circle-dashed', tone: 'muted', label: 'pending' };
    case 'canceled':
      return { icon: 'circle-slash', tone: 'muted', label: 'canceled' };
  }
}

/** `fix-auth-tokens → main`. */
export const branchesLine = (mr: MergeRequest): string => `${mr.sourceBranch} → ${mr.targetBranch}`;

/**
 * The provider's own "open a merge request for this branch" page, targeting
 * the default branch. Null when the repo is not on a known provider or the
 * branch IS the default branch (nothing to merge it into).
 */
export function newMergeRequestUrl(
  context: MergeRequestsContext | null,
  branch: string,
): string | null {
  if (!context?.provider || !context.webBase || !context.projectRef) return null;
  const target = context.defaultBranch;
  if (target && target === branch) return null;
  const base = `${context.webBase}/${context.projectRef}`;
  if (context.provider === 'github') {
    return target
      ? `${base}/compare/${encodeURIComponent(target)}...${encodeURIComponent(branch)}?expand=1`
      : `${base}/pull/new/${encodeURIComponent(branch)}`;
  }
  const q = new URLSearchParams({ 'merge_request[source_branch]': branch });
  if (target) q.set('merge_request[target_branch]', target);
  return `${base}/-/merge_requests/new?${q.toString()}`;
}

/** The empty/unavailable line under the section header; null = rows follow. */
export function unavailableMessage(context: MergeRequestsContext | null): string | null {
  if (!context) return null;
  const host = context.provider === 'github' ? 'GitHub' : 'GitLab';
  switch (context.reason) {
    case 'not-connected':
      return `Connect ${host} in Settings › Integrations to list ${providerWords(context.provider).noun}s here.`;
    case 'capability-off':
      return `Git is switched off for this project in Settings › Integrations.`;
    case 'unsupported-remote':
      return "This repository's origin is not a GitHub or GitLab repository.";
    case 'no-remote':
      return 'This repository has no origin remote.';
    case 'unreadable':
      return "Could not read this repository's origin - is its server reachable?";
    default:
      return null;
  }
}

/**
 * Which refs this clone compares for a merge request's diff: the source and
 * target as the remote has them (`origin/<branch>`) when the clone tracks
 * them - the provider's truth, not a local branch that may be behind - else
 * the local branch of that name. Null = this clone has not seen one of them
 * (fetch first), or a fork (its branch is not on origin at all).
 */
export function mergeRequestRefs(
  mr: MergeRequest,
  refs: {
    branches: readonly { name: string }[];
    remotes: readonly { name: string; branches: readonly string[] }[];
  } | null,
): { base: string; head: string } | null {
  if (mr.fromFork || !refs) return null;
  const pick = (branch: string): string | null => {
    const remote =
      refs.remotes.find((r) => r.name === 'origin' && r.branches.includes(branch)) ??
      refs.remotes.find((r) => r.branches.includes(branch));
    if (remote) return `${remote.name}/${branch}`;
    return refs.branches.some((b) => b.name === branch) ? branch : null;
  };
  const head = pick(mr.sourceBranch);
  const base = pick(mr.targetBranch);
  return head && base ? { base, head } : null;
}

/** Open review threads (on diff lines, not resolved) - what the request panel counts as open. */
export function openReviewThreads(threads: { kind: string; resolved: boolean }[]): number {
  return threads.filter((t) => t.kind === 'review' && !t.resolved).length;
}
