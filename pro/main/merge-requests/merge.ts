/**
 * Merging a pull / merge request from the app
 * - the pure half: the provider's answers read into one detail shape,
 * the reasons a merge is blocked in the user's words, and the requests a
 * merge sends. The provider is the authority on mergeability: nothing here
 * re-implements branch protection, and nothing bypasses it.
 */

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export const MERGE_METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];

export type MergeDetail = {
  /** The head the panel shows - every merge sends it back (a moved branch is refused). */
  headSha: string;
  draft: boolean;
  /** Whether the provider would merge it right now. */
  mergeable: boolean;
  /** The provider still works it out (GitHub's `unknown`, GitLab's `checking`): ask again soon. */
  pending: boolean;
  /** Why it cannot be merged now, one sentence each; empty when it can. */
  blockers: string[];
  /** The methods this repository allows, the preferred first. */
  methods: MergeMethod[];
  /** Merge-when-checks-pass: offered (`available`), and whether it is armed. */
  autoMerge: { available: boolean; enabled: boolean };
  /** Whether the app offers to delete the source branch (off when the provider does it itself). */
  deleteBranch: { offered: boolean; checked: boolean };
  /** GitLab: the branch must be rebased on its target first, and the provider can do it. */
  rebaseable: boolean;
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * GitHub: `GET /repos/{o}/{r}/pulls/{n}` and `GET /repos/{o}/{r}`.
 * `mergeable_state`: clean / unstable (non-required checks fail) / has_hooks
 * merge; blocked / behind / dirty / draft do not; unknown = still computing.
 */
export function githubMergeDetail(pull: unknown, repo: unknown): MergeDetail | null {
  const p = pull as Record<string, unknown> | null;
  const r = (repo ?? {}) as Record<string, unknown>;
  const head = (p?.head ?? {}) as Record<string, unknown>;
  const base = (p?.base ?? {}) as Record<string, unknown>;
  const headSha = str(head.sha);
  if (!p || !headSha || p.state !== 'open') return null;
  const state = str(p.mergeable_state);
  const draft = p.draft === true;
  const target = str(base.ref) || 'the target branch';
  const mergeable = ['clean', 'unstable', 'has_hooks'].includes(state) && !draft;
  const pending = state === 'unknown' || p.mergeable === null;
  const blockers: string[] = [];
  if (draft) blockers.push('It is a draft - mark it ready for review first.');
  else if (state === 'dirty') blockers.push(`It has conflicts with ${target}.`);
  else if (state === 'behind') blockers.push(`The branch is behind ${target} - update it first.`);
  else if (state === 'blocked') {
    blockers.push('Required reviews or checks are not satisfied yet.');
  } else if (pending) blockers.push('GitHub is still working out whether it can be merged.');
  const methods: MergeMethod[] = [];
  // A repository answer without the switches (no push access) allows nothing it does not say.
  if (r.allow_merge_commit !== false) methods.push('merge');
  if (r.allow_squash_merge !== false) methods.push('squash');
  if (r.allow_rebase_merge !== false) methods.push('rebase');
  const fork = str((head.repo as Record<string, unknown> | null)?.full_name);
  const own = str((base.repo as Record<string, unknown> | null)?.full_name);
  const autoDeletes = r.delete_branch_on_merge === true;
  return {
    headSha,
    draft,
    mergeable,
    pending,
    blockers,
    methods,
    autoMerge: {
      available: r.allow_auto_merge === true && !draft && state === 'blocked',
      enabled: p.auto_merge != null,
    },
    // A fork's branch is not ours to delete; the provider deletes it itself when set to.
    deleteBranch: { offered: !autoDeletes && !!fork && fork === own, checked: false },
    rebaseable: false,
  };
}

/** GitLab's `detailed_merge_status` in the user's words; null = mergeable or still checking. */
const GITLAB_BLOCKERS: Record<string, string> = {
  ci_must_pass: 'The pipeline must pass first.',
  ci_still_running: 'The pipeline is still running.',
  discussions_not_resolved: 'Some threads are not resolved yet.',
  draft_status: 'It is a draft - mark it ready first.',
  not_approved: 'It needs more approvals.',
  requested_changes: 'A reviewer requested changes.',
  conflict: 'It has conflicts with the target branch.',
  need_rebase: 'The branch must be rebased on the target branch first.',
  blocked_status: 'Another merge request blocks it.',
  not_open: 'It is not open.',
  external_status_checks: 'External status checks have not passed.',
  jira_association_missing: 'Its title or description must name a Jira issue.',
  security_policy_violations: 'A security policy blocks it.',
  commits_status: 'Its commits do not meet the project rules.',
  locked_paths: 'It changes locked paths.',
  locked_lfs_files: 'It changes locked LFS files.',
  title_regex: 'Its title does not match the project rule.',
  merge_time: 'It can only be merged in the merge window.',
};

/**
 * GitLab: `GET /projects/:id/merge_requests/:iid` and `GET /projects/:id`.
 * The merge method is the PROJECT's (merge / rebase_merge / ff): the app
 * offers it plus squash where `squash_option` allows - never a method the
 * project does not use.
 */
export function gitlabMergeDetail(mr: unknown, project: unknown): MergeDetail | null {
  const m = mr as Record<string, unknown> | null;
  const p = (project ?? {}) as Record<string, unknown>;
  const headSha = str(m?.sha);
  if (!m || !headSha || m.state !== 'opened') return null;
  const status = str(m.detailed_merge_status);
  const draft = m.draft === true || m.work_in_progress === true;
  // A rebase GitLab runs in the background reads as still deciding until it lands.
  const pending =
    ['checking', 'unchecked', 'preparing', 'approvals_syncing'].includes(status) ||
    m.rebase_in_progress === true;
  const mergeable = status === 'mergeable';
  const blockers: string[] = [];
  if (!mergeable && !pending) {
    blockers.push(GITLAB_BLOCKERS[status] ?? 'GitLab does not allow merging it yet.');
  } else if (pending) blockers.push('GitLab is still checking whether it can be merged.');
  const squash = str(p.squash_option);
  const methods: MergeMethod[] =
    squash === 'always'
      ? ['squash']
      : squash === 'never'
        ? ['merge']
        : squash === 'default_on'
          ? ['squash', 'merge']
          : ['merge', 'squash'];
  return {
    headSha,
    draft,
    mergeable,
    pending,
    blockers,
    methods,
    autoMerge: {
      available: status === 'ci_still_running' || status === 'ci_must_pass',
      enabled: m.merge_when_pipeline_succeeds === true,
    },
    deleteBranch: {
      offered: m.force_remove_source_branch !== true,
      checked: p.remove_source_branch_after_merge === true,
    },
    rebaseable: status === 'need_rebase' && m.rebase_in_progress !== true,
  };
}

/** `PUT /repos/{o}/{r}/pulls/{n}/merge`. */
export function githubMergeBody(method: MergeMethod, sha: string): Record<string, unknown> {
  return { merge_method: method, sha };
}

/**
 * `PUT /projects/:id/merge_requests/:iid/merge`. Auto-merge is `auto_merge`
 * on GitLab 17 and `merge_when_pipeline_succeeds` before it; GitLab ignores
 * a parameter it does not know, so both ride along.
 */
export function gitlabMergeBody(opts: {
  method: MergeMethod;
  sha: string;
  deleteBranch: boolean;
  auto: boolean;
}): Record<string, unknown> {
  return {
    sha: opts.sha,
    squash: opts.method === 'squash',
    should_remove_source_branch: opts.deleteBranch,
    ...(opts.auto ? { auto_merge: true, merge_when_pipeline_succeeds: true } : {}),
  };
}

/** GitHub's GraphQL enum for a method. */
export const githubMergeEnum = (m: MergeMethod): string => m.toUpperCase();

/** A GitLab draft's title with its `Draft:` / `WIP:` marker taken off (mark ready). */
export function undraftTitle(title: string): string {
  return title.replace(/^\s*(?:\[draft\]|\(draft\)|draft:|draft\s*-|wip:|\[wip\])\s*/i, '').trim();
}

/** A merge refusal in the user's words (405 not mergeable, 409 head moved). */
export function readMergeError(status: number, json: unknown): string {
  const r = json as Record<string, unknown> | null;
  const said = typeof r?.message === 'string' ? r.message : '';
  if (status === 409) {
    return 'The branch moved since this was shown - look at the new commits, then merge again.';
  }
  if (status === 405 || status === 406 || status === 422) {
    return said ? `Not merged: ${said}` : 'The provider would not merge it right now.';
  }
  return said || `The provider refused the merge (HTTP ${status}).`;
}
