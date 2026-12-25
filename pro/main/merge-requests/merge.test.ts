import { describe, expect, it } from 'vitest';
import {
  githubMergeDetail,
  gitlabMergeBody,
  gitlabMergeDetail,
  readMergeError,
  undraftTitle,
} from './merge';

const SHA = 'a'.repeat(40);

/** A GitHub pull as `GET /repos/{o}/{r}/pulls/{n}` answers it. */
function pull(over: Record<string, unknown> = {}) {
  return {
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null,
    head: { sha: SHA, ref: 'export-dialog', repo: { full_name: 'acme/web-dashboard' } },
    base: { ref: 'main', repo: { full_name: 'acme/web-dashboard' } },
    ...over,
  };
}
const REPO = {
  allow_merge_commit: true,
  allow_squash_merge: true,
  allow_rebase_merge: false,
  allow_auto_merge: true,
  delete_branch_on_merge: false,
};

describe('githubMergeDetail', () => {
  it('reads a clean pull as mergeable with the methods the repository allows', () => {
    expect(githubMergeDetail(pull(), REPO)).toEqual({
      headSha: SHA,
      draft: false,
      mergeable: true,
      pending: false,
      blockers: [],
      methods: ['merge', 'squash'],
      autoMerge: { available: false, enabled: false },
      deleteBranch: { offered: true, checked: false },
      rebaseable: false,
    });
  });

  it('merges past failing optional checks (unstable) but never a blocked one', () => {
    expect(githubMergeDetail(pull({ mergeable_state: 'unstable' }), REPO)?.mergeable).toBe(true);
    const blocked = githubMergeDetail(pull({ mergeable_state: 'blocked' }), REPO);
    expect(blocked).toMatchObject({
      mergeable: false,
      blockers: ['Required reviews or checks are not satisfied yet.'],
      // Auto-merge is what a blocked pull is offered, where the repository allows it.
      autoMerge: { available: true, enabled: false },
    });
    expect(
      githubMergeDetail(pull({ mergeable_state: 'blocked' }), { ...REPO, allow_auto_merge: false })
        ?.autoMerge.available,
    ).toBe(false);
  });

  it('names conflicts, a branch behind its target and a draft', () => {
    expect(githubMergeDetail(pull({ mergeable_state: 'dirty' }), REPO)?.blockers).toEqual([
      'It has conflicts with main.',
    ]);
    expect(githubMergeDetail(pull({ mergeable_state: 'behind' }), REPO)?.blockers).toEqual([
      'The branch is behind main - update it first.',
    ]);
    const draft = githubMergeDetail(pull({ draft: true, mergeable_state: 'draft' }), REPO);
    expect(draft).toMatchObject({ draft: true, mergeable: false });
    expect(draft?.blockers[0]).toContain('draft');
  });

  it('says GitHub is still deciding, so the bar asks again', () => {
    expect(
      githubMergeDetail(pull({ mergeable: null, mergeable_state: 'unknown' }), REPO),
    ).toMatchObject({ pending: true, mergeable: false });
  });

  it('never offers to delete a fork branch, or one GitHub deletes itself', () => {
    expect(
      githubMergeDetail(
        pull({ head: { sha: SHA, ref: 'x', repo: { full_name: 'jamesc/web-dashboard' } } }),
        REPO,
      )?.deleteBranch.offered,
    ).toBe(false);
    expect(
      githubMergeDetail(pull(), { ...REPO, delete_branch_on_merge: true })?.deleteBranch.offered,
    ).toBe(false);
  });

  it('reads an armed auto-merge, and nothing for a closed pull', () => {
    expect(
      githubMergeDetail(pull({ auto_merge: { merge_method: 'squash' } }), REPO)?.autoMerge.enabled,
    ).toBe(true);
    expect(githubMergeDetail(pull({ state: 'closed' }), REPO)).toBeNull();
  });
});

/** A GitLab merge request as `GET /projects/:id/merge_requests/:iid` answers it. */
function mr(over: Record<string, unknown> = {}) {
  return {
    state: 'opened',
    sha: SHA,
    draft: false,
    detailed_merge_status: 'mergeable',
    merge_when_pipeline_succeeds: false,
    force_remove_source_branch: false,
    ...over,
  };
}

describe('gitlabMergeDetail', () => {
  it("offers the project's merge plus squash as its squash option allows", () => {
    expect(gitlabMergeDetail(mr(), { squash_option: 'default_off' })?.methods).toEqual([
      'merge',
      'squash',
    ]);
    expect(gitlabMergeDetail(mr(), { squash_option: 'default_on' })?.methods).toEqual([
      'squash',
      'merge',
    ]);
    expect(gitlabMergeDetail(mr(), { squash_option: 'always' })?.methods).toEqual(['squash']);
    expect(gitlabMergeDetail(mr(), { squash_option: 'never' })?.methods).toEqual(['merge']);
  });

  it('says why a merge request is blocked, and offers auto-merge while the pipeline runs', () => {
    expect(gitlabMergeDetail(mr({ detailed_merge_status: 'not_approved' }), {})).toMatchObject({
      mergeable: false,
      blockers: ['It needs more approvals.'],
      autoMerge: { available: false },
    });
    expect(
      gitlabMergeDetail(mr({ detailed_merge_status: 'ci_still_running' }), {})?.autoMerge.available,
    ).toBe(true);
    expect(
      gitlabMergeDetail(mr({ detailed_merge_status: 'some_new_status' }), {})?.blockers,
    ).toEqual(['GitLab does not allow merging it yet.']);
  });

  it("follows the project's delete-branch default, unless the request forces it", () => {
    expect(
      gitlabMergeDetail(mr(), { remove_source_branch_after_merge: true })?.deleteBranch,
    ).toEqual({ offered: true, checked: true });
    expect(
      gitlabMergeDetail(mr({ force_remove_source_branch: true }), {})?.deleteBranch.offered,
    ).toBe(false);
  });

  it('reads a checking status as pending', () => {
    expect(gitlabMergeDetail(mr({ detailed_merge_status: 'checking' }), {})).toMatchObject({
      pending: true,
      mergeable: false,
    });
  });
});

describe('the merge requests', () => {
  it('sends GitLab the head, squash, branch removal - and both auto-merge spellings', () => {
    expect(gitlabMergeBody({ method: 'squash', sha: SHA, deleteBranch: true, auto: true })).toEqual(
      {
        sha: SHA,
        squash: true,
        should_remove_source_branch: true,
        auto_merge: true,
        merge_when_pipeline_succeeds: true,
      },
    );
    expect(
      gitlabMergeBody({ method: 'merge', sha: SHA, deleteBranch: false, auto: false }),
    ).toEqual({
      sha: SHA,
      squash: false,
      should_remove_source_branch: false,
    });
  });

  it('takes the draft marker off a GitLab title', () => {
    expect(undraftTitle('Draft: Add the export dialog')).toBe('Add the export dialog');
    expect(undraftTitle('[Draft] Add it')).toBe('Add it');
    expect(undraftTitle('WIP: Add it')).toBe('Add it');
    expect(undraftTitle('Add the drafts view')).toBe('Add the drafts view');
  });

  it('explains a moved head and a refusal', () => {
    expect(readMergeError(409, { message: 'Head branch was modified.' })).toContain('branch moved');
    expect(readMergeError(405, { message: 'Pull Request is not mergeable' })).toBe(
      'Not merged: Pull Request is not mergeable',
    );
  });
});

describe('GitLab rebase', () => {
  it('offers a rebase for a request that needs one, and waits while it runs', () => {
    expect(gitlabMergeDetail(mr({ detailed_merge_status: 'need_rebase' }), {})).toMatchObject({
      rebaseable: true,
      mergeable: false,
    });
    expect(
      gitlabMergeDetail(mr({ detailed_merge_status: 'need_rebase', rebase_in_progress: true }), {}),
    ).toMatchObject({ rebaseable: false, pending: true });
    expect(gitlabMergeDetail(mr(), {})?.rebaseable).toBe(false);
  });
});
