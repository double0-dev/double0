import { describe, expect, it } from 'vitest';
import {
  githubRepoVars,
  mapGithubPullRequests,
  mapGitlabMergeRequests,
  parseDefaultBranch,
} from './model';

/**
 * The provider answers are mapped to one row shape the dock and the MR panel
 * read. The fixtures follow each GraphQL query's field names exactly - a
 * renamed field would read as an empty row, never as an error, so these are
 * the guard.
 */

const gitlabMr = (over: Record<string, unknown> = {}) => ({
  iid: '241',
  title: 'fix(auth): tolerate clock skew',
  draft: false,
  webUrl: 'https://gitlab.com/acme/production-pipeline/-/merge_requests/241',
  sourceBranch: 'fix-auth-tokens',
  targetBranch: 'main',
  createdAt: '2026-09-24T10:00:00Z',
  description: 'Retries the refresh once.',
  author: { username: 'emmaw', name: 'Emma Wilson' },
  reviewers: {
    nodes: [
      {
        username: 'jcarter',
        name: 'James Carter',
        avatarUrl: '/uploads/-/system/user/avatar/7/avatar.png',
        mergeRequestInteraction: { reviewState: 'REVIEWED', approved: true },
      },
      {
        username: 'swhitfield',
        name: 'Sam Whitfield',
        mergeRequestInteraction: { reviewState: 'UNREVIEWED', approved: false },
      },
    ],
  },
  approvedBy: { nodes: [{ username: 'jcarter' }] },
  approvalsRequired: 2,
  headPipeline: { iid: '24816', status: 'SUCCESS' },
  sourceProjectId: 11,
  targetProjectId: 11,
  commitCount: 2,
  diffStatsSummary: { additions: 84, deletions: 21, fileCount: 7 },
  ...over,
});

describe('mapGitlabMergeRequests', () => {
  it('maps a merge request with reviewers, approvals, pipeline and stats', () => {
    const [mr] = mapGitlabMergeRequests({ project: { mergeRequests: { nodes: [gitlabMr()] } } });
    expect(mr).toEqual({
      number: 241,
      title: 'fix(auth): tolerate clock skew',
      draft: false,
      url: 'https://gitlab.com/acme/production-pipeline/-/merge_requests/241',
      sourceBranch: 'fix-auth-tokens',
      targetBranch: 'main',
      fromFork: false,
      author: { login: 'emmaw', name: 'Emma Wilson' },
      createdAt: '2026-09-24T10:00:00Z',
      description: 'Retries the refresh once.',
      reviewers: [
        {
          login: 'jcarter',
          name: 'James Carter',
          state: 'approved',
          // GitLab answers an upload path - resolved against the host.
          avatarUrl: 'https://gitlab.com/uploads/-/system/user/avatar/7/avatar.png',
        },
        { login: 'swhitfield', name: 'Sam Whitfield', state: 'waiting', avatarUrl: null },
      ],
      approvals: { given: 1, required: 2 },
      // One of two required approvals - not approved yet.
      review: null,
      pipeline: { state: 'passed', label: '#24816' },
      stats: { commits: 2, files: 7, additions: 84, deletions: 21 },
    });
  });

  it('reads approved once enough approvals are in, and changes requested over it', () => {
    const approved = mapGitlabMergeRequests({
      project: { mergeRequests: { nodes: [gitlabMr({ approvalsRequired: 1 })] } },
    })[0];
    expect(approved.review).toBe('approved');
    const blocked = mapGitlabMergeRequests({
      project: {
        mergeRequests: {
          nodes: [
            gitlabMr({
              approvalsRequired: 1,
              reviewers: {
                nodes: [
                  {
                    username: 'swhitfield',
                    name: 'Sam Whitfield',
                    mergeRequestInteraction: { reviewState: 'REQUESTED_CHANGES', approved: false },
                  },
                ],
              },
            }),
          ],
        },
      },
    })[0];
    expect(blocked.review).toBe('changes-requested');
  });

  it('maps a draft with a running pipeline, and a missing pipeline to null', () => {
    const [draft, bare] = mapGitlabMergeRequests({
      project: {
        mergeRequests: {
          nodes: [
            gitlabMr({ draft: true, headPipeline: { iid: '24820', status: 'RUNNING' } }),
            gitlabMr({ headPipeline: null, approvedBy: { nodes: [] } }),
          ],
        },
      },
    });
    expect(draft).toMatchObject({ draft: true, pipeline: { state: 'running' } });
    expect(bare.pipeline).toBeNull();
    expect(bare.approvals.given).toBe(0);
  });

  it('answers nothing for an empty or malformed payload', () => {
    expect(mapGitlabMergeRequests(null)).toEqual([]);
    expect(mapGitlabMergeRequests({ project: null })).toEqual([]);
  });
});

const githubPr = (over: Record<string, unknown> = {}) => ({
  number: 128,
  title: 'feat: rate limiting on the API',
  isDraft: false,
  url: 'https://github.com/acme/web-dashboard/pull/128',
  headRefName: 'feat/rate-limiting',
  baseRefName: 'main',
  isCrossRepository: false,
  createdAt: '2026-09-23T08:00:00Z',
  body: 'Adds a token bucket.',
  author: { login: 'jcarter', name: 'James Carter' },
  reviewDecision: 'REVIEW_REQUIRED',
  reviewRequests: {
    nodes: [
      {
        requestedReviewer: {
          login: 'emmaw',
          name: 'Emma Wilson',
          avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
        },
      },
    ],
  },
  latestReviews: {
    nodes: [{ state: 'CHANGES_REQUESTED', author: { login: 'swhitfield', name: 'Sam Whitfield' } }],
  },
  additions: 120,
  deletions: 4,
  changedFiles: 5,
  commits: { totalCount: 3, nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
  ...over,
});

describe('mapGithubPullRequests', () => {
  it('maps a pull request: requested reviewers wait, reviews carry their verdict', () => {
    const [pr] = mapGithubPullRequests({ repository: { pullRequests: { nodes: [githubPr()] } } });
    expect(pr).toMatchObject({
      number: 128,
      draft: false,
      sourceBranch: 'feat/rate-limiting',
      targetBranch: 'main',
      author: { login: 'jcarter', name: 'James Carter' },
      reviewers: [
        {
          login: 'emmaw',
          name: 'Emma Wilson',
          state: 'waiting',
          avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
        },
        { login: 'swhitfield', name: 'Sam Whitfield', state: 'changes-requested', avatarUrl: null },
      ],
      approvals: { given: 0, required: null },
      review: null,
      pipeline: { state: 'failed', label: null },
      stats: { commits: 3, files: 5, additions: 120, deletions: 4 },
    });
  });

  it('shows a re-requested reviewer as waiting, not with the old verdict', () => {
    const [pr] = mapGithubPullRequests({
      repository: {
        pullRequests: {
          nodes: [
            githubPr({
              latestReviews: {
                nodes: [{ state: 'APPROVED', author: { login: 'emmaw', name: 'Emma Wilson' } }],
              },
            }),
          ],
        },
      },
    });
    expect(pr.reviewers).toEqual([
      {
        login: 'emmaw',
        name: 'Emma Wilson',
        state: 'waiting',
        avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
      },
    ]);
    expect(pr.approvals.given).toBe(0);
  });

  it('takes the review decision for the chip and a pending rollup as running', () => {
    const [pr] = mapGithubPullRequests({
      repository: {
        pullRequests: {
          nodes: [
            githubPr({
              reviewDecision: 'APPROVED',
              commits: {
                totalCount: 1,
                nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }],
              },
            }),
          ],
        },
      },
    });
    expect(pr.review).toBe('approved');
    expect(pr.pipeline).toEqual({ state: 'running', label: null });
  });
});

describe('merge requests from a fork', () => {
  it('marks a GitLab MR whose source project is not the target', () => {
    const [own, fork] = mapGitlabMergeRequests({
      project: {
        mergeRequests: {
          nodes: [gitlabMr(), gitlabMr({ iid: '250', sourceProjectId: 99, targetProjectId: 11 })],
        },
      },
    });
    expect(own.fromFork).toBe(false);
    expect(fork.fromFork).toBe(true);
  });

  it('marks a cross-repository GitHub pull request', () => {
    const [pr] = mapGithubPullRequests({
      repository: { pullRequests: { nodes: [githubPr({ isCrossRepository: true })] } },
    });
    expect(pr.fromFork).toBe(true);
  });
});

describe('helpers', () => {
  it('splits owner/name and refuses anything else', () => {
    expect(githubRepoVars('acme/web-dashboard')).toEqual({ owner: 'acme', name: 'web-dashboard' });
    expect(githubRepoVars('acme')).toBeNull();
    expect(githubRepoVars('acme/group/web')).toBeNull();
  });

  it("reads origin's default branch off the symbolic ref", () => {
    expect(parseDefaultBranch('refs/remotes/origin/main\n')).toBe('main');
    expect(parseDefaultBranch('refs/remotes/origin/release/1.4')).toBe('release/1.4');
    expect(parseDefaultBranch('')).toBeNull();
  });
});
