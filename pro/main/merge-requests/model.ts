/**
 * Merge requests (GitLab) and pull requests (GitHub) for the Changes dock's
 * MERGE REQUESTS section. Pure:
 * the GraphQL queries and the mapping from each provider's answer to one
 * shape - Electron-free so the mapping is tested on its own; index.ts only
 * fetches and answers IPC around it.
 */

export type MergeRequestProvider = 'gitlab' | 'github';

export type ReviewState = 'approved' | 'changes-requested' | 'waiting';

export type PipelineState = 'passed' | 'failed' | 'running' | 'pending' | 'canceled';

export type MergeRequest = {
  /** `!241` / `#241` without the sigil. */
  number: number;
  title: string;
  draft: boolean;
  url: string;
  sourceBranch: string;
  targetBranch: string;
  /** The source branch lives in another repository (a fork): this clone's
   * origin does not have it, so it cannot be revealed or checked out here. */
  fromFork: boolean;
  author: { login: string; name: string };
  /** ISO timestamp. */
  createdAt: string;
  description: string;
  /** `avatarUrl` is absolute (GitLab's relative upload paths are resolved
   * against the host); null = none, the panel shows initials. */
  reviewers: { login: string; name: string; state: ReviewState; avatarUrl: string | null }[];
  /** How many approvals it has, and needs (null = the provider sets no rule). */
  approvals: { given: number; required: number | null };
  /** The row's chip: approved / changes requested - null while undecided. */
  review: 'approved' | 'changes-requested' | null;
  /** The latest pipeline / check rollup on the source branch; null = none. */
  pipeline: { state: PipelineState; label: string | null } | null;
  stats: { commits: number; files: number; additions: number; deletions: number } | null;
};

export type MergeRequestsContext = {
  provider: MergeRequestProvider | null;
  available: boolean;
  reason:
    | 'no-root'
    | 'no-remote'
    /** The origin could not be read (a host that is away, git missing). */
    | 'unreadable'
    | 'unsupported-remote'
    | 'not-connected'
    | 'capability-off'
    | null;
  /** The connected account's login - for a Mine / To review filter (the dock
   * lists every open MR for now, 2026-09-25). */
  login: string | null;
  webBase: string | null;
  projectRef: string | null;
  /** origin's default branch (`origin/HEAD`), the target of a new MR. */
  defaultBranch: string | null;
};

export const GITLAB_MERGE_REQUESTS_QUERY = `
query DockMergeRequests($fullPath: ID!) {
  project(fullPath: $fullPath) {
    mergeRequests(state: opened, first: 50, sort: UPDATED_DESC) {
      nodes {
        iid
        title
        draft
        webUrl
        sourceBranch
        targetBranch
        sourceProjectId
        targetProjectId
        createdAt
        description
        author { username name }
        reviewers { nodes { username name avatarUrl mergeRequestInteraction { reviewState approved } } }
        approvedBy { nodes { username } }
        approvalsRequired
        headPipeline { iid status }
        commitCount
        diffStatsSummary { additions deletions fileCount }
      }
    }
  }
}`;

export const GITHUB_PULL_REQUESTS_QUERY = `
query DockPullRequests($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        isDraft
        url
        headRefName
        baseRefName
        isCrossRepository
        createdAt
        body
        author { login ... on User { name } }
        reviewDecision
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login name avatarUrl } } } }
        latestReviews(first: 20) { nodes { state author { login avatarUrl ... on User { name } } } }
        additions
        deletions
        changedFiles
        commits(last: 1) { totalCount nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const nodes = (v: unknown): Obj[] => {
  const list = obj(v).nodes;
  return Array.isArray(list) ? list.map(obj) : [];
};

const GITLAB_PIPELINE: Record<string, PipelineState> = {
  success: 'passed',
  failed: 'failed',
  running: 'running',
  pending: 'pending',
  created: 'pending',
  waiting_for_resource: 'pending',
  preparing: 'pending',
  scheduled: 'pending',
  manual: 'pending',
  canceled: 'canceled',
  canceling: 'canceled',
  skipped: 'canceled',
};

function gitlabReviewState(interaction: Obj): ReviewState {
  if (interaction.approved === true) return 'approved';
  const state = str(interaction.reviewState).toUpperCase();
  if (state === 'REQUESTED_CHANGES') return 'changes-requested';
  if (state === 'APPROVED') return 'approved';
  return 'waiting';
}

/** An avatar URL as the page can load it: absolute as given, a GitLab upload
 * path (`/uploads/…`) resolved against the host, anything else dropped. */
function avatarOf(raw: unknown, webBase: string): string | null {
  const url = str(raw);
  if (/^https:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return `${webBase}${url}`;
  return null;
}

/** GitLab's `project.mergeRequests` answer → rows. */
export function mapGitlabMergeRequests(
  data: unknown,
  webBase = 'https://gitlab.com',
): MergeRequest[] {
  const project = obj(obj(data).project);
  return nodes(project.mergeRequests).map((mr) => {
    const approvedBy = new Set(nodes(mr.approvedBy).map((u) => str(u.username)));
    const reviewers = nodes(mr.reviewers).map((r) => {
      const login = str(r.username);
      const state = approvedBy.has(login)
        ? 'approved'
        : gitlabReviewState(obj(r.mergeRequestInteraction));
      return {
        login,
        name: str(r.name) || login,
        state,
        avatarUrl: avatarOf(r.avatarUrl, webBase),
      };
    });
    const pipeline = obj(mr.headPipeline);
    const pipelineState = GITLAB_PIPELINE[str(pipeline.status).toLowerCase()];
    const stats = obj(mr.diffStatsSummary);
    const required = typeof mr.approvalsRequired === 'number' ? mr.approvalsRequired : null;
    const author = obj(mr.author);
    return {
      number: Number.parseInt(str(mr.iid), 10) || num(mr.iid),
      title: str(mr.title),
      draft: mr.draft === true,
      url: str(mr.webUrl),
      sourceBranch: str(mr.sourceBranch),
      targetBranch: str(mr.targetBranch),
      fromFork:
        mr.sourceProjectId != null &&
        mr.targetProjectId != null &&
        String(mr.sourceProjectId) !== String(mr.targetProjectId),
      author: { login: str(author.username), name: str(author.name) || str(author.username) },
      createdAt: str(mr.createdAt),
      description: str(mr.description),
      reviewers,
      approvals: { given: approvedBy.size, required },
      review: reviewers.some((r) => r.state === 'changes-requested')
        ? 'changes-requested'
        : approvedBy.size > 0 && (required == null || approvedBy.size >= required)
          ? 'approved'
          : null,
      pipeline: pipelineState
        ? {
            state: pipelineState,
            label: pipeline.iid ? `#${str(pipeline.iid) || num(pipeline.iid)}` : null,
          }
        : null,
      stats:
        mr.diffStatsSummary != null
          ? {
              commits: num(mr.commitCount),
              files: num(stats.fileCount),
              additions: num(stats.additions),
              deletions: num(stats.deletions),
            }
          : null,
    };
  });
}

const GITHUB_ROLLUP: Record<string, PipelineState> = {
  SUCCESS: 'passed',
  FAILURE: 'failed',
  ERROR: 'failed',
  PENDING: 'running',
  EXPECTED: 'pending',
};

/** GitHub's `repository.pullRequests` answer → rows. */
export function mapGithubPullRequests(data: unknown): MergeRequest[] {
  const repo = obj(obj(data).repository);
  return nodes(repo.pullRequests).map((pr) => {
    const byLogin = new Map<
      string,
      { login: string; name: string; state: ReviewState; avatarUrl: string | null }
    >();
    for (const req of nodes(pr.reviewRequests)) {
      const who = obj(req.requestedReviewer);
      const login = str(who.login);
      if (login) {
        byLogin.set(login, {
          login,
          name: str(who.name) || login,
          state: 'waiting',
          avatarUrl: avatarOf(who.avatarUrl, 'https://github.com'),
        });
      }
    }
    let approvals = 0;
    for (const review of nodes(pr.latestReviews)) {
      const who = obj(review.author);
      const login = str(who.login);
      if (!login) continue;
      const state = str(review.state);
      // A re-requested review wins over an older verdict - it is waiting again.
      if (byLogin.has(login)) continue;
      if (state === 'APPROVED') approvals++;
      const mapped: ReviewState =
        state === 'APPROVED'
          ? 'approved'
          : state === 'CHANGES_REQUESTED'
            ? 'changes-requested'
            : 'waiting';
      byLogin.set(login, {
        login,
        name: str(who.name) || login,
        state: mapped,
        avatarUrl: avatarOf(who.avatarUrl, 'https://github.com'),
      });
    }
    const commits = obj(pr.commits);
    const rollup = obj(obj(obj(nodes(commits)[0]).commit).statusCheckRollup);
    const rollupState = GITHUB_ROLLUP[str(rollup.state)];
    const decision = str(pr.reviewDecision);
    const author = obj(pr.author);
    return {
      number: num(pr.number),
      title: str(pr.title),
      draft: pr.isDraft === true,
      url: str(pr.url),
      sourceBranch: str(pr.headRefName),
      targetBranch: str(pr.baseRefName),
      fromFork: pr.isCrossRepository === true,
      author: { login: str(author.login), name: str(author.name) || str(author.login) },
      createdAt: str(pr.createdAt),
      description: str(pr.body),
      reviewers: [...byLogin.values()],
      approvals: { given: approvals, required: null },
      review:
        decision === 'APPROVED'
          ? 'approved'
          : decision === 'CHANGES_REQUESTED'
            ? 'changes-requested'
            : null,
      pipeline: rollupState ? { state: rollupState, label: null } : null,
      stats: {
        commits: num(commits.totalCount),
        files: num(pr.changedFiles),
        additions: num(pr.additions),
        deletions: num(pr.deletions),
      },
    };
  });
}

/** `owner/name` → GraphQL variables; null for anything else. */
export function githubRepoVars(projectRef: string): { owner: string; name: string } | null {
  const [owner, name, ...rest] = projectRef.split('/');
  return owner && name && rest.length === 0 ? { owner, name } : null;
}

/** `refs/remotes/origin/main` (git symbolic-ref output) → `main`. */
export function parseDefaultBranch(symref: string): string | null {
  const m = /^refs\/remotes\/[^/]+\/(.+)$/.exec(symref.trim());
  return m ? m[1] : null;
}
