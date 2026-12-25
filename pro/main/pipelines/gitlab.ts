import type {
  ManualJob,
  PipelineStage,
  PipelineStatus,
  PipelineSourceKind,
  PipelineSummary,
  PipelineActionResult,
  StageJob,
} from './types';

/**
 * GitLab adapter: reads AND mutations over the GraphQL API (one request
 * returns the whole table - the REST pipeline list omits duration/user/stages,
 * costing two extra calls per row; the mutations take the same GIDs the reads
 * return). Verified against the live gitlab.com schema on 2026-08-04.
 */

const GRAPHQL_URL = 'https://gitlab.com/api/graphql';

type GraphqlResult = { data?: unknown; errors?: { message?: unknown }[] };

async function graphql(
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data?: unknown; error?: string; status?: number }> {
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'double0-desktop',
      },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401) return { error: 'GitLab rejected the token.', status: 401 };
    const json = (await res.json().catch(() => null)) as GraphqlResult | null;
    if (!res.ok || !json) return { error: `GitLab request failed (HTTP ${res.status}).` };
    if (json.errors?.length) {
      const message = json.errors
        .map((e) => (typeof e?.message === 'string' ? e.message : ''))
        .filter(Boolean)
        .join('; ');
      return { error: message || 'GitLab query failed.' };
    }
    return { data: json.data };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not reach GitLab.' };
  }
}

// GraphQL PipelineStatusEnum / CiJobStatus (uppercase) and CiStage.status
// (lowercase string) both funnel through here.
const STATUS_MAP: Record<string, PipelineStatus> = {
  created: 'created',
  waiting_for_resource: 'pending',
  waiting_for_callback: 'pending',
  preparing: 'pending',
  pending: 'pending',
  running: 'running',
  success: 'success',
  failed: 'failed',
  canceled: 'canceled',
  canceling: 'canceled',
  skipped: 'skipped',
  manual: 'blocked',
  scheduled: 'scheduled',
};

const toStatus = (raw: unknown): PipelineStatus =>
  (typeof raw === 'string' && STATUS_MAP[raw.toLowerCase()]) || 'pending';

const SOURCE_MAP: Record<string, PipelineSourceKind> = {
  push: 'branch',
  web: 'manual',
  trigger: 'other',
  schedule: 'schedule',
  api: 'other',
  pipeline: 'other',
  merge_request_event: 'merge_request',
  parent_pipeline: 'other',
};

const PIPELINES_QUERY = `
query ProjectPipelines($fullPath: ID!, $first: Int!, $after: String, $ref: String) {
  project(fullPath: $fullPath) {
    id
    pipelines(first: $first, after: $after, ref: $ref) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id iid path sha status source ref
        createdAt duration
        retryable cancelable
        commit { title }
        user { name avatarUrl }
        mergeRequest { iid sourceProjectId targetProjectId }
        stages {
          nodes {
            name status
            jobs { nodes { id name status playable retryable cancelable manualJob } }
          }
        }
      }
    }
  }
}
`;

export type RawStageJob = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  playable?: unknown;
  retryable?: unknown;
  cancelable?: unknown;
  manualJob?: unknown;
};

export type RawPipeline = {
  id?: unknown;
  iid?: unknown;
  path?: unknown;
  sha?: unknown;
  status?: unknown;
  source?: unknown;
  ref?: unknown;
  createdAt?: unknown;
  duration?: unknown;
  retryable?: unknown;
  cancelable?: unknown;
  commit?: { title?: unknown } | null;
  user?: { name?: unknown; avatarUrl?: unknown } | null;
  mergeRequest?: { iid?: unknown; sourceProjectId?: unknown; targetProjectId?: unknown } | null;
  stages?: {
    nodes?:
      { name?: unknown; status?: unknown; jobs?: { nodes?: RawStageJob[] | null } | null }[] | null;
  } | null;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * Whether a merge request pipeline runs code from another project (a fork's
 * merge request). One that does not name both projects cannot be told apart
 * from one, and counts as one.
 */
export function mergeRequestFromFork(raw: RawPipeline): boolean {
  const mr = raw.mergeRequest;
  if (!mr) return false;
  const from = mr.sourceProjectId;
  const to = mr.targetProjectId;
  if (from == null || to == null) return true;
  return String(from) !== String(to);
}

/** Exported for tests - the pure GraphQL→PipelineSummary mapping. */
export function normalizePipeline(raw: RawPipeline, webBase: string): PipelineSummary | null {
  const id = str(raw.id);
  const iid = str(raw.iid);
  if (!id || !iid) return null;
  const source = str(raw.source) ?? '';
  const mrIid = str(raw.mergeRequest?.iid);
  // A parallel raw list per stage so `manualJobs` below can filter on the
  // `manualJob` flag without carrying it into the normalized StageJob shape.
  const rawJobsByStage: RawStageJob[][] = [];
  const stages: PipelineStage[] = (raw.stages?.nodes ?? [])
    .map((s) => {
      const name = str(s?.name);
      if (!name) return null;
      const rawJobs = s?.jobs?.nodes ?? [];
      const jobs: StageJob[] = rawJobs
        .map((j) => {
          const jobId = str(j?.id);
          const jobName = str(j?.name);
          if (!jobId || !jobName) return null;
          return {
            id: jobId,
            name: jobName,
            status: toStatus(j?.status),
            playable: j?.playable === true,
            retryable: j?.retryable === true,
            cancelable: j?.cancelable === true,
          };
        })
        .filter((j): j is StageJob => j != null);
      rawJobsByStage.push(rawJobs);
      return { name, status: toStatus(s?.status), jobs };
    })
    .filter((s): s is PipelineStage => s != null);
  // The row-level play menu: manual jobs that can be started right now.
  const manualJobs: ManualJob[] = rawJobsByStage
    .flat()
    .filter((j) => j?.manualJob === true && j?.playable === true)
    .map((j) => {
      const jobId = str(j?.id);
      const name = str(j?.name);
      return jobId && name ? { id: jobId, name } : null;
    })
    .filter((j): j is ManualJob => j != null);
  const actorName = str(raw.user?.name);
  return {
    id,
    number: iid,
    title: str(raw.commit?.title) ?? '(no commit message)',
    webUrl: `${webBase}${str(raw.path) ?? ''}`,
    ref: str(raw.ref) ?? '',
    sourceKind: mrIid ? 'merge_request' : (SOURCE_MAP[source] ?? 'other'),
    mrNumber: mrIid,
    sha: str(raw.sha) ?? '',
    status: toStatus(raw.status),
    createdAt: str(raw.createdAt) ?? new Date().toISOString(),
    durationSec: typeof raw.duration === 'number' ? raw.duration : null,
    actor: actorName ? { name: actorName, avatarUrl: str(raw.user?.avatarUrl) } : null,
    stages,
    retryable: raw.retryable === true,
    canRetryFailed: false,
    cancelable: raw.cancelable === true,
    manualJobs,
    workflow: null,
    ...(mergeRequestFromFork(raw) ? { fromFork: true } : {}),
  };
}

export type GitlabPage = {
  pipelines?: PipelineSummary[];
  hasNextPage?: boolean;
  cursor?: string | null;
  /** Project GID - the cable client's `ciJobProcessed` fallback needs it. */
  projectId?: string | null;
  error?: string;
  /** HTTP status behind a rejection (401) - the feed turns those into a reason. */
  status?: number;
};

export async function listGitlabPipelines(
  token: string,
  fullPath: string,
  webBase: string,
  opts: { first?: number; after?: string | null; ref?: string | null } = {},
): Promise<GitlabPage> {
  const r = await graphql(token, PIPELINES_QUERY, {
    fullPath,
    first: opts.first ?? 30,
    after: opts.after ?? null,
    ref: opts.ref ?? null,
  });
  if (r.error) return { error: r.error, ...(r.status ? { status: r.status } : {}) };
  const project = (r.data as { project?: unknown } | null)?.project as {
    id?: unknown;
    pipelines?: {
      pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
      nodes?: RawPipeline[] | null;
    } | null;
  } | null;
  if (!project) return { error: 'Project not found on GitLab (or the token cannot see it).' };
  const conn = project.pipelines;
  const pipelines = (conn?.nodes ?? [])
    .map((raw) => normalizePipeline(raw, webBase))
    .filter((p): p is PipelineSummary => p != null);
  return {
    pipelines,
    hasNextPage: conn?.pageInfo?.hasNextPage === true,
    cursor: str(conn?.pageInfo?.endCursor),
    projectId: str(project.id),
  };
}

// Every CI mutation payload carries an `errors: [String!]!` list. The job id
// types differ per mutation (introspected): jobPlay/jobRetry take
// CiProcessableID! (Ci::Build GIDs coerce - Build < Processable), jobCancel
// takes CiBuildID!.
const MUTATIONS = {
  retryPipeline: 'mutation($id: CiPipelineID!) { pipelineRetry(input: {id: $id}) { errors } }',
  cancelPipeline: 'mutation($id: CiPipelineID!) { pipelineCancel(input: {id: $id}) { errors } }',
  playJob: 'mutation($id: CiProcessableID!) { jobPlay(input: {id: $id}) { errors } }',
  retryJob: 'mutation($id: CiProcessableID!) { jobRetry(input: {id: $id}) { errors } }',
  cancelJob: 'mutation($id: CiBuildID!) { jobCancel(input: {id: $id}) { errors } }',
} as const;

export type GitlabPipelineAction = keyof typeof MUTATIONS;

export type GitlabActionResult = PipelineActionResult & {
  /** HTTP status behind a rejection (401) - see `GitlabPage.status`. */
  status?: number;
};

export async function runGitlabAction(
  token: string,
  action: GitlabPipelineAction,
  id: string,
): Promise<GitlabActionResult> {
  const r = await graphql(token, MUTATIONS[action], { id });
  if (r.error) {
    // Mutations need a full `api`-scope PAT; a read-only token 403s here.
    const hint = /403|forbidden/i.test(r.error)
      ? ' The token may be read-only - Pipelines actions need the api scope (Settings → Integrations).'
      : '';
    return { error: r.error + hint, ...(r.status ? { status: r.status } : {}) };
  }
  const payload = r.data as Record<string, { errors?: unknown[] } | null> | null;
  const errors = payload?.[Object.keys(payload ?? {})[0] ?? '']?.errors ?? [];
  if (Array.isArray(errors) && errors.length > 0) {
    return { error: errors.filter((e) => typeof e === 'string').join('; ') || 'GitLab refused.' };
  }
  return { ok: true };
}
