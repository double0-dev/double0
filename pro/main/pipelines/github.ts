import { createHash } from 'node:crypto';
import type {
  JobStep,
  PipelineActionResult,
  PipelineSourceKind,
  PipelineStage,
  PipelineStatus,
  PipelineSummary,
  StageJob,
} from './types';
import { githubApiBase } from '../demo-github';

/**
 * GitHub Actions adapter: REST
 * reads with ETag conditional requests (a 304 does not count against the rate
 * limit) and the run/job mutations. A workflow run is a pipeline row; each of
 * its jobs becomes a one-job stage, so the table's bubbles are jobs and a
 * bubble's popover lists that job's steps. GitHub has no push channel, so the
 * feed just polls.
 */

const API_BASE = githubApiBase();
const TIMEOUT_MS = 20_000;
/** How many runs' jobs are fetched at once on a cold page. */
const JOBS_CONCURRENCY = 6;

type Cached = { etag: string; json: unknown };

/**
 * The conditional-request cache: ETag + body per (token, path). A token change
 * (reconnect with another account) misses rather than serving the old
 * account's rows. Bounded - the oldest entry goes first.
 */
const etagCache = new Map<string, Cached>();
const ETAG_CACHE_MAX = 600;

/**
 * A finished run's jobs never change again (until a re-run bumps its
 * `run_attempt`), so they are kept by `id:attempt:updated_at` and never
 * re-requested - only unfinished runs cost a (conditional) request per poll.
 */
const finishedJobs = new Map<string, PipelineStage[]>();
const FINISHED_JOBS_MAX = 300;

/** Test seam: forget every cached response. */
export function resetGithubCaches(): void {
  etagCache.clear();
  finishedJobs.clear();
}

const tokenKey = (token: string): string =>
  createHash('sha256').update(token).digest('hex').slice(0, 16);

function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as string);
}

type GetResult = { json?: unknown; error?: string; status?: number };

async function githubGet(token: string, path: string): Promise<GetResult> {
  const key = `${tokenKey(token)} ${path}`;
  const cached = etagCache.get(key);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'double0-desktop',
        ...(cached ? { 'If-None-Match': cached.etag } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { error: 'GitHub did not respond in time.' };
    }
    return { error: err instanceof Error ? err.message : 'Could not reach GitHub.' };
  }
  if (res.status === 304 && cached) return { json: cached.json };
  if (res.status === 401) return { error: 'GitHub rejected the token.', status: 401 };
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) return { error: failureMessage(res.status, json), status: res.status };
  const etag = res.headers.get('etag');
  if (etag) remember(etagCache, key, { etag, json }, ETAG_CACHE_MAX);
  return { json };
}

const SCOPE_HINT =
  'The token needs the repo scope (classic) or Actions: read and write (fine-grained) - reconnect in Settings → Integrations.';

function failureMessage(status: number, json: unknown): string {
  const message = (json as { message?: unknown } | null)?.message;
  const said = typeof message === 'string' && message ? message : null;
  // 404 is what GitHub answers when the token cannot see the repository at all;
  // an under-scoped token gets 403 "Resource not accessible". Other 403s (a
  // run too old to re-run) are the provider's own words, shown as they are.
  if (status === 404 || (status === 403 && /not accessible|permission/i.test(said ?? ''))) {
    return `${said ?? `GitHub refused (HTTP ${status})`}. ${SCOPE_HINT}`;
  }
  return said ?? `GitHub request failed (HTTP ${status}).`;
}

// --- mapping ------------------------------------------------------------------

/**
 * GitHub's `status` + `conclusion` pair → ours. `waiting` (a job held by an
 * environment's required reviewers) and `action_required` (a run that needs
 * approval) are both `blocked` - the view labels it Waiting for GitHub.
 */
export function toGithubStatus(status: unknown, conclusion: unknown): PipelineStatus {
  if (status === 'completed') {
    switch (conclusion) {
      case 'success':
        return 'success';
      case 'failure':
      case 'timed_out':
      case 'startup_failure':
        return 'failed';
      case 'cancelled':
        return 'canceled';
      case 'skipped':
      case 'neutral':
      case 'stale':
        return 'skipped';
      case 'action_required':
        return 'blocked';
      default:
        return 'pending';
    }
  }
  switch (status) {
    case 'in_progress':
      return 'running';
    case 'waiting':
    case 'action_required':
      return 'blocked';
    default:
      // queued, requested, pending
      return 'pending';
  }
}

const EVENT_MAP: Record<string, PipelineSourceKind> = {
  push: 'branch',
  pull_request: 'merge_request',
  pull_request_target: 'merge_request',
  merge_group: 'merge_request',
  schedule: 'schedule',
  workflow_dispatch: 'manual',
  repository_dispatch: 'manual',
  release: 'tag',
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const idStr = (v: unknown): string | null =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v);

/** Whole seconds between two ISO stamps; null when either is missing. */
function secondsBetween(from: unknown, to: unknown): number | null {
  const a = Date.parse(str(from) ?? '');
  const b = Date.parse(str(to) ?? '');
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round((b - a) / 1000);
}

export type RawStep = {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  started_at?: unknown;
  completed_at?: unknown;
};

export type RawJob = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  started_at?: unknown;
  completed_at?: unknown;
  steps?: RawStep[] | null;
};

export type RawRun = {
  id?: unknown;
  name?: unknown;
  run_number?: unknown;
  run_attempt?: unknown;
  display_title?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  event?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  run_started_at?: unknown;
  actor?: { login?: unknown; avatar_url?: unknown } | null;
  triggering_actor?: { login?: unknown; avatar_url?: unknown } | null;
  pull_requests?: { number?: unknown }[] | null;
  head_commit?: { message?: unknown } | null;
  /** The repository the run's code came from, and the one it ran in. */
  head_repository?: { full_name?: unknown } | null;
  repository?: { full_name?: unknown } | null;
};

/**
 * Whether a run's code came from another repository (a fork's pull request).
 * A pull request run that names neither repository cannot be told apart
 * from one, and counts as one.
 */
export function runFromFork(raw: RawRun): boolean {
  const head = str(raw.head_repository?.full_name)?.toLowerCase();
  const base = str(raw.repository?.full_name)?.toLowerCase();
  if (head && base) return head !== base;
  return (str(raw.event) ?? '').startsWith('pull_request');
}

/** Exported for tests - one job → a one-job stage (the row's bubble). */
export function normalizeJob(raw: RawJob, runCompleted: boolean): PipelineStage | null {
  const id = idStr(raw.id);
  const name = str(raw.name);
  if (!id || !name) return null;
  const status = toGithubStatus(raw.status, raw.conclusion);
  const steps: JobStep[] = (raw.steps ?? [])
    .map((s) => {
      const stepName = str(s?.name);
      if (!stepName) return null;
      return {
        name: stepName,
        status: toGithubStatus(s?.status, s?.conclusion),
        durationSec: secondsBetween(s?.started_at, s?.completed_at),
      };
    })
    .filter((s): s is JobStep => s != null);
  const job: StageJob = {
    id,
    name,
    status,
    playable: false,
    // GitHub re-runs a single job only once its whole run has finished.
    retryable: runCompleted && raw.status === 'completed',
    // Jobs cannot be canceled one by one - only the run.
    cancelable: false,
    steps,
    webUrl: str(raw.html_url),
    durationSec: secondsBetween(raw.started_at, raw.completed_at),
  };
  return { name, status, jobs: [job] };
}

/** Exported for tests - the REST run (+ its jobs) → PipelineSummary. */
export function normalizeRun(raw: RawRun, stages: PipelineStage[]): PipelineSummary | null {
  const id = idStr(raw.id);
  const number = idStr(raw.run_number);
  if (!id || !number) return null;
  const status = toGithubStatus(raw.status, raw.conclusion);
  const completed = raw.status === 'completed';
  const prNumber = idStr(raw.pull_requests?.[0]?.number);
  const event = str(raw.event) ?? '';
  const sourceKind: PipelineSourceKind = prNumber ? 'merge_request' : (EVENT_MAP[event] ?? 'other');
  const actor = raw.triggering_actor ?? raw.actor ?? null;
  const login = str(actor?.login);
  const commitLine = str(raw.head_commit?.message)?.split('\n')[0] ?? null;
  return {
    id,
    number,
    title: str(raw.display_title) ?? commitLine ?? '(no title)',
    webUrl: str(raw.html_url) ?? '',
    ref: str(raw.head_branch) ?? '',
    sourceKind,
    mrNumber: prNumber,
    sha: str(raw.head_sha) ?? '',
    status,
    createdAt: str(raw.run_started_at) ?? str(raw.created_at) ?? new Date().toISOString(),
    durationSec: completed ? secondsBetween(raw.run_started_at, raw.updated_at) : null,
    actor: login ? { name: login, avatarUrl: str(actor?.avatar_url) } : null,
    stages,
    retryable: completed,
    canRetryFailed: completed && (status === 'failed' || status === 'canceled'),
    cancelable: !completed,
    manualJobs: [],
    workflow: str(raw.name),
    ...(runFromFork(raw) ? { fromFork: true } : {}),
  };
}

// --- reads ----------------------------------------------------------------------

export type GithubPage = {
  pipelines?: PipelineSummary[];
  hasNextPage?: boolean;
  /** The next page number, as the feed's opaque cursor. */
  cursor?: string | null;
  error?: string;
  status?: number;
};

const repoPathOf = (repo: string): string => repo.split('/').map(encodeURIComponent).join('/');

async function runStages(token: string, repo: string, run: RawRun): Promise<PipelineStage[]> {
  const id = idStr(run.id);
  if (!id) return [];
  const attempt = idStr(run.run_attempt) ?? '1';
  const completed = run.status === 'completed';
  const doneKey = `${tokenKey(token)} ${id}:${attempt}:${str(run.updated_at) ?? ''}`;
  if (completed) {
    const done = finishedJobs.get(doneKey);
    if (done) return done;
  }
  const r = await githubGet(
    token,
    `/repos/${repoPathOf(repo)}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
  );
  // A run whose jobs could not be read still shows - just without bubbles.
  if (r.error) return [];
  const jobs = ((r.json as { jobs?: RawJob[] } | null)?.jobs ?? [])
    .map((j) => normalizeJob(j, completed))
    .filter((s): s is PipelineStage => s != null);
  if (completed) remember(finishedJobs, doneKey, jobs, FINISHED_JOBS_MAX);
  return jobs;
}

/** Map with at most `limit` promises in flight, keeping input order. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function listGithubRuns(
  token: string,
  repo: string,
  opts: { perPage?: number; page?: string | null; branch?: string | null } = {},
): Promise<GithubPage> {
  const perPage = opts.perPage ?? 30;
  const page = Math.max(1, Number.parseInt(opts.page ?? '1', 10) || 1);
  const query = new URLSearchParams({ per_page: String(perPage), page: String(page) });
  if (opts.branch) query.set('branch', opts.branch);
  const r = await githubGet(token, `/repos/${repoPathOf(repo)}/actions/runs?${query}`);
  if (r.error) return { error: r.error, ...(r.status ? { status: r.status } : {}) };
  const body = r.json as { total_count?: unknown; workflow_runs?: RawRun[] } | null;
  const runs = body?.workflow_runs ?? [];
  const stages = await mapLimited(runs, JOBS_CONCURRENCY, (run) => runStages(token, repo, run));
  const pipelines = runs
    .map((run, i) => normalizeRun(run, stages[i]))
    .filter((p): p is PipelineSummary => p != null);
  const total = typeof body?.total_count === 'number' ? body.total_count : 0;
  const hasNextPage = page * perPage < total;
  return { pipelines, hasNextPage, cursor: hasNextPage ? String(page + 1) : null };
}

// --- mutations ------------------------------------------------------------------

export type GithubPipelineAction =
  'retryPipeline' | 'retryFailed' | 'cancelPipeline' | 'retryJob' | 'cancelJob' | 'playJob';

export type GithubActionResult = PipelineActionResult & { status?: number };

const ACTION_PATHS: Partial<Record<GithubPipelineAction, (id: string) => string>> = {
  retryPipeline: (id) => `/actions/runs/${id}/rerun`,
  retryFailed: (id) => `/actions/runs/${id}/rerun-failed-jobs`,
  cancelPipeline: (id) => `/actions/runs/${id}/cancel`,
  retryJob: (id) => `/actions/jobs/${id}/rerun`,
};

export async function runGithubAction(
  token: string,
  repo: string,
  action: GithubPipelineAction,
  id: string,
): Promise<GithubActionResult> {
  const path = ACTION_PATHS[action];
  if (!path) {
    return {
      error:
        action === 'cancelJob'
          ? 'GitHub Actions cancels whole runs, not single jobs.'
          : 'GitHub Actions has no manual jobs to play.',
    };
  }
  // Ids come from our own snapshot, but they reach a URL - digits only.
  if (!/^\d+$/.test(id)) return { error: 'Bad run or job id.' };
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/repos/${repoPathOf(repo)}${path(id)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'double0-desktop',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not reach GitHub.' };
  }
  if (res.ok) return { ok: true };
  if (res.status === 401) return { error: 'GitHub rejected the token.', status: 401 };
  const json: unknown = await res.json().catch(() => null);
  return { error: failureMessage(res.status, json), status: res.status };
}
