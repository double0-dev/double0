import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listGithubRuns,
  normalizeJob,
  normalizeRun,
  resetGithubCaches,
  runGithubAction,
  toGithubStatus,
  type RawJob,
  type RawRun,
} from './github';

/**
 * The GitHub Actions adapter: how a workflow run and its jobs land in the
 * shared pipeline model, the request economy behind a 10 s poll (ETags, the
 * finished-jobs cache) and the run/job mutations. Fixtures follow the REST
 * payloads of `GET /repos/{o}/{r}/actions/runs` and `.../attempts/{n}/jobs`.
 */

const RUN: RawRun = {
  id: 412001,
  name: 'CI',
  run_number: 412,
  run_attempt: 1,
  display_title: 'Add rate limiting to session API',
  head_branch: 'feat/rate-limiting',
  head_sha: '4f2a91c2e51d20a4b6950c732ee9090c475fb188',
  event: 'push',
  status: 'completed',
  conclusion: 'failure',
  html_url: 'https://github.com/acme/web-dashboard/actions/runs/412001',
  created_at: '2026-09-23T10:00:00Z',
  run_started_at: '2026-09-23T10:00:05Z',
  updated_at: '2026-09-23T10:04:08Z',
  actor: { login: 'emmaw', avatar_url: 'https://avatars.example.com/emmaw' },
  triggering_actor: { login: 'jamesc', avatar_url: 'https://avatars.example.com/jamesc' },
  pull_requests: [],
};

const JOB: RawJob = {
  id: 9001,
  name: 'test',
  status: 'completed',
  conclusion: 'failure',
  html_url: 'https://github.com/acme/web-dashboard/actions/runs/412001/job/9001',
  started_at: '2026-09-23T10:01:00Z',
  completed_at: '2026-09-23T10:02:42Z',
  steps: [
    {
      name: 'Checkout',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-09-23T10:01:00Z',
      completed_at: '2026-09-23T10:01:02Z',
    },
    {
      name: 'Run pnpm test',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-09-23T10:01:48Z',
      completed_at: '2026-09-23T10:02:42Z',
    },
    { name: 'Upload coverage', status: 'completed', conclusion: 'skipped' },
  ],
};

describe('toGithubStatus', () => {
  it.each([
    ['completed', 'success', 'success'],
    ['completed', 'failure', 'failed'],
    ['completed', 'timed_out', 'failed'],
    ['completed', 'startup_failure', 'failed'],
    ['completed', 'cancelled', 'canceled'],
    ['completed', 'skipped', 'skipped'],
    ['completed', 'neutral', 'skipped'],
    ['completed', 'stale', 'skipped'],
    ['completed', 'action_required', 'blocked'],
    ['in_progress', null, 'running'],
    ['queued', null, 'pending'],
    ['requested', null, 'pending'],
    ['pending', null, 'pending'],
    // A job held for an environment's required reviewers - the Waiting chip.
    ['waiting', null, 'blocked'],
  ])('%s + %s → %s', (status, conclusion, expected) => {
    expect(toGithubStatus(status, conclusion)).toBe(expected);
  });
});

describe('normalizeJob', () => {
  it('turns a job into a one-job stage carrying its steps, log link and run time', () => {
    const stage = normalizeJob(JOB, true)!;
    expect(stage.name).toBe('test');
    expect(stage.status).toBe('failed');
    expect(stage.jobs).toEqual([
      {
        id: '9001',
        name: 'test',
        status: 'failed',
        playable: false,
        retryable: true,
        cancelable: false,
        webUrl: 'https://github.com/acme/web-dashboard/actions/runs/412001/job/9001',
        durationSec: 102,
        steps: [
          { name: 'Checkout', status: 'success', durationSec: 2 },
          { name: 'Run pnpm test', status: 'failed', durationSec: 54 },
          // A skipped step never started - no run time, not a zero.
          { name: 'Upload coverage', status: 'skipped', durationSec: null },
        ],
      },
    ]);
  });

  it('offers no job re-run while the run is still going', () => {
    // GitHub refuses a single-job re-run until the whole run has finished.
    expect(normalizeJob(JOB, false)!.jobs[0].retryable).toBe(false);
  });

  it('rejects a job without an id or a name', () => {
    expect(normalizeJob({ ...JOB, id: undefined }, true)).toBeNull();
    expect(normalizeJob({ ...JOB, name: '' }, true)).toBeNull();
  });
});

describe('normalizeRun', () => {
  it('maps a finished run onto the pipeline summary', () => {
    const p = normalizeRun(RUN, [])!;
    expect(p).toMatchObject({
      id: '412001',
      number: '412',
      title: 'Add rate limiting to session API',
      webUrl: 'https://github.com/acme/web-dashboard/actions/runs/412001',
      ref: 'feat/rate-limiting',
      sourceKind: 'branch',
      mrNumber: null,
      status: 'failed',
      createdAt: '2026-09-23T10:00:05Z',
      durationSec: 243,
      workflow: 'CI',
      retryable: true,
      canRetryFailed: true,
      cancelable: false,
      manualJobs: [],
    });
  });

  it('credits whoever triggered this attempt, falling back to the original actor', () => {
    // A re-run by James of Emma's push is James's run.
    expect(normalizeRun(RUN, [])!.actor).toEqual({
      name: 'jamesc',
      avatarUrl: 'https://avatars.example.com/jamesc',
    });
    expect(normalizeRun({ ...RUN, triggering_actor: null }, [])!.actor?.name).toBe('emmaw');
  });

  it('marks a run with a pull request as one, whatever the event', () => {
    const p = normalizeRun(
      { ...RUN, event: 'pull_request', pull_requests: [{ number: 1241 }] },
      [],
    )!;
    expect(p.sourceKind).toBe('merge_request');
    expect(p.mrNumber).toBe('1241');
  });

  // A fork's pull request runs a stranger's code, and its log
  // is a stranger's text - the automations never send it to an agent.
  it("marks a run from a fork's pull request, and one it cannot tell apart from one", () => {
    const own = { full_name: 'acme/web-dashboard' };
    expect(normalizeRun({ ...RUN, head_repository: own, repository: own }, [])!.fromFork).toBe(
      undefined,
    );
    expect(
      normalizeRun(
        {
          ...RUN,
          event: 'pull_request',
          head_repository: { full_name: 'stranger/web-dashboard' },
          repository: own,
        },
        [],
      )!.fromFork,
    ).toBe(true);
    // Case is GitHub's own business: the same repository is not a fork.
    expect(
      normalizeRun(
        { ...RUN, head_repository: { full_name: 'Acme/Web-Dashboard' }, repository: own },
        [],
      )!.fromFork,
    ).toBe(undefined);
    expect(normalizeRun({ ...RUN, event: 'pull_request_target' }, [])!.fromFork).toBe(true);
    expect(normalizeRun({ ...RUN, event: 'push' }, [])!.fromFork).toBe(undefined);
  });

  it.each([
    ['schedule', 'schedule'],
    ['workflow_dispatch', 'manual'],
    ['release', 'tag'],
    ['workflow_run', 'other'],
  ])('maps the %s event to %s', (event, kind) => {
    expect(normalizeRun({ ...RUN, event }, [])!.sourceKind).toBe(kind);
  });

  it('lets a running run be canceled but not re-run, with no duration yet', () => {
    const p = normalizeRun({ ...RUN, status: 'in_progress', conclusion: null }, [])!;
    expect(p.status).toBe('running');
    expect(p.cancelable).toBe(true);
    expect(p.retryable).toBe(false);
    expect(p.canRetryFailed).toBe(false);
    // updated_at moves with every job - it is not an end time while running.
    expect(p.durationSec).toBeNull();
  });

  it('re-runs a passed run whole - there are no failed jobs to pick', () => {
    const p = normalizeRun({ ...RUN, conclusion: 'success' }, [])!;
    expect(p.retryable).toBe(true);
    expect(p.canRetryFailed).toBe(false);
  });

  it('offers failed-jobs re-run on a canceled run too', () => {
    expect(normalizeRun({ ...RUN, conclusion: 'cancelled' }, [])!.canRetryFailed).toBe(true);
  });

  it('falls back to the head commit line when there is no display title', () => {
    const p = normalizeRun(
      { ...RUN, display_title: undefined, head_commit: { message: 'Fix login\n\nLong body' } },
      [],
    )!;
    expect(p.title).toBe('Fix login');
  });

  it('rejects a run without an id or number', () => {
    expect(normalizeRun({ ...RUN, id: undefined }, [])).toBeNull();
    expect(normalizeRun({ ...RUN, run_number: undefined }, [])).toBeNull();
  });
});

// --- the wire ------------------------------------------------------------------

type Reply = { status: number; body?: unknown; etag?: string };

/**
 * A fake GitHub: `routes` answers by path prefix; a request carrying the
 * route's ETag in If-None-Match gets a 304, the way the real API does.
 */
function fakeGithub(routes: Record<string, Reply>) {
  const calls: { url: string; method: string; ifNoneMatch: string | null }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const path = url.replace('https://api.github.com', '');
    calls.push({
      url: path,
      method: init.method ?? 'GET',
      ifNoneMatch: headers.get('If-None-Match'),
    });
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    const reply = key ? routes[key] : { status: 404, body: { message: 'Not Found' } };
    if (reply.etag && headers.get('If-None-Match') === reply.etag) {
      return new Response(null, { status: 304 });
    }
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.etag ? { etag: reply.etag } : {},
    });
  });
  vi.stubGlobal('fetch', fetchFn);
  return { calls, routes };
}

const RUNS_PATH = '/repos/acme/web-dashboard/actions/runs?';
const jobsPath = (id: number | string, attempt = 1): string =>
  `/repos/acme/web-dashboard/actions/runs/${id}/attempts/${attempt}/jobs`;

describe('listGithubRuns', () => {
  beforeEach(() => resetGithubCaches());
  afterEach(() => vi.unstubAllGlobals());

  it('lists runs with their jobs as bubbles and pages by number', async () => {
    const { calls } = fakeGithub({
      [RUNS_PATH]: { status: 200, body: { total_count: 86, workflow_runs: [RUN] } },
      [jobsPath(412001)]: { status: 200, body: { jobs: [JOB] } },
    });
    const page = await listGithubRuns('ghp_test', 'acme/web-dashboard', { perPage: 30 });
    expect(page.error).toBeUndefined();
    expect(page.pipelines).toHaveLength(1);
    expect(page.pipelines![0].stages.map((s) => s.name)).toEqual(['test']);
    expect(page.hasNextPage).toBe(true);
    expect(page.cursor).toBe('2');
    expect(calls[0].url).toBe(`${RUNS_PATH}per_page=30&page=1`);
  });

  it('passes the branch filter and the cursor through', async () => {
    const { calls } = fakeGithub({
      [RUNS_PATH]: { status: 200, body: { total_count: 31, workflow_runs: [] } },
    });
    const page = await listGithubRuns('ghp_test', 'acme/web-dashboard', {
      perPage: 30,
      page: '2',
      branch: 'feat/rate-limiting',
    });
    expect(calls[0].url).toBe(`${RUNS_PATH}per_page=30&page=2&branch=feat%2Frate-limiting`);
    // Page 2 of 31 runs is the last one.
    expect(page.hasNextPage).toBe(false);
    expect(page.cursor).toBeNull();
  });

  it('never asks for a finished run’s jobs twice', async () => {
    // 30 finished runs polled every 10 s would otherwise cost 30 requests a
    // tick for jobs that cannot change.
    const { calls } = fakeGithub({
      [RUNS_PATH]: { status: 200, body: { total_count: 1, workflow_runs: [RUN] } },
      [jobsPath(412001)]: { status: 200, body: { jobs: [JOB] } },
    });
    await listGithubRuns('ghp_test', 'acme/web-dashboard');
    await listGithubRuns('ghp_test', 'acme/web-dashboard');
    expect(calls.filter((c) => c.url.includes('/jobs'))).toHaveLength(1);
  });

  it('asks again once a re-run bumps the attempt', async () => {
    const { calls, routes } = fakeGithub({
      [RUNS_PATH]: { status: 200, body: { total_count: 1, workflow_runs: [RUN] } },
      [jobsPath(412001)]: { status: 200, body: { jobs: [JOB] } },
      [jobsPath(412001, 2)]: { status: 200, body: { jobs: [{ ...JOB, conclusion: 'success' }] } },
    });
    await listGithubRuns('ghp_test', 'acme/web-dashboard');
    routes[RUNS_PATH] = {
      status: 200,
      body: {
        total_count: 1,
        workflow_runs: [
          { ...RUN, run_attempt: 2, conclusion: 'success', updated_at: '2026-09-23T11:00:00Z' },
        ],
      },
    };
    const page = await listGithubRuns('ghp_test', 'acme/web-dashboard');
    expect(calls.map((c) => c.url)).toContain(`${jobsPath(412001, 2)}?per_page=100`);
    expect(page.pipelines![0].stages[0].status).toBe('success');
  });

  it('re-asks for an unfinished run’s jobs with its ETag, and reuses a 304', async () => {
    const running = { ...RUN, status: 'in_progress', conclusion: null };
    const { calls } = fakeGithub({
      [RUNS_PATH]: {
        status: 200,
        body: { total_count: 1, workflow_runs: [running] },
        etag: '"runs-1"',
      },
      [jobsPath(412001)]: {
        status: 200,
        body: { jobs: [{ ...JOB, status: 'in_progress', conclusion: null }] },
        etag: '"jobs-1"',
      },
    });
    await listGithubRuns('ghp_test', 'acme/web-dashboard');
    const second = await listGithubRuns('ghp_test', 'acme/web-dashboard');
    const jobCalls = calls.filter((c) => c.url.includes('/jobs'));
    expect(jobCalls).toHaveLength(2);
    expect(jobCalls[1].ifNoneMatch).toBe('"jobs-1"');
    expect(calls[2].ifNoneMatch).toBe('"runs-1"');
    // The 304s served the cached bodies - same rows as the first poll.
    expect(second.pipelines![0].stages[0].status).toBe('running');
  });

  it('keeps a run whose jobs could not be read, just without bubbles', async () => {
    fakeGithub({
      [RUNS_PATH]: { status: 200, body: { total_count: 1, workflow_runs: [RUN] } },
      [jobsPath(412001)]: { status: 500, body: null },
    });
    const page = await listGithubRuns('ghp_test', 'acme/web-dashboard');
    expect(page.pipelines).toHaveLength(1);
    expect(page.pipelines![0].stages).toEqual([]);
  });

  it('carries the status of a rejected token', async () => {
    fakeGithub({ [RUNS_PATH]: { status: 401, body: { message: 'Bad credentials' } } });
    await expect(listGithubRuns('ghp_bad', 'acme/web-dashboard')).resolves.toEqual({
      error: 'GitHub rejected the token.',
      status: 401,
    });
  });

  it('names the missing scope when the token cannot see the repository', async () => {
    fakeGithub({ [RUNS_PATH]: { status: 404, body: { message: 'Not Found' } } });
    const page = await listGithubRuns('ghp_test', 'acme/web-dashboard');
    expect(page.error).toMatch(/^Not Found\. The token needs the repo scope/);
    expect(page.status).toBe(404);
  });
});

describe('runGithubAction', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['retryPipeline', '412001', '/repos/acme/web-dashboard/actions/runs/412001/rerun'],
    ['retryFailed', '412001', '/repos/acme/web-dashboard/actions/runs/412001/rerun-failed-jobs'],
    ['cancelPipeline', '412001', '/repos/acme/web-dashboard/actions/runs/412001/cancel'],
    ['retryJob', '9001', '/repos/acme/web-dashboard/actions/jobs/9001/rerun'],
  ] as const)('%s posts to %s', async (action, id, path) => {
    const { calls } = fakeGithub({ [path]: { status: 201, body: {} } });
    await expect(runGithubAction('ghp_test', 'acme/web-dashboard', action, id)).resolves.toEqual({
      ok: true,
    });
    expect(calls).toEqual([{ url: path, method: 'POST', ifNoneMatch: null }]);
  });

  it('refuses what GitHub Actions cannot do, without a request', async () => {
    const { calls } = fakeGithub({});
    const cancel = await runGithubAction('ghp_test', 'acme/web-dashboard', 'cancelJob', '9001');
    expect(cancel.error).toMatch(/whole runs/);
    const play = await runGithubAction('ghp_test', 'acme/web-dashboard', 'playJob', '9001');
    expect(play.error).toMatch(/no manual jobs/);
    expect(calls).toHaveLength(0);
  });

  it('refuses an id that is not a number - it would land in the URL', async () => {
    const { calls } = fakeGithub({});
    const r = await runGithubAction('ghp_test', 'acme/web-dashboard', 'retryPipeline', '1/../../x');
    expect(r.error).toBe('Bad run or job id.');
    expect(calls).toHaveLength(0);
  });

  it('points an under-scoped token at the scope it lacks', async () => {
    const path = '/repos/acme/web-dashboard/actions/runs/412001/cancel';
    fakeGithub({
      [path]: { status: 403, body: { message: 'Resource not accessible by integration' } },
    });
    const r = await runGithubAction('ghp_test', 'acme/web-dashboard', 'cancelPipeline', '412001');
    expect(r.error).toMatch(
      /Resource not accessible by integration\. The token needs the repo scope/,
    );
    expect(r.status).toBe(403);
  });

  it('shows any other refusal in GitHub’s own words', async () => {
    // A 403 is also how GitHub says a run is too old to re-run - no scope hint.
    const path = '/repos/acme/web-dashboard/actions/runs/412001/rerun';
    const message = 'Unable to re-run this workflow run because it was created over a month ago';
    fakeGithub({ [path]: { status: 403, body: { message } } });
    const r = await runGithubAction('ghp_test', 'acme/web-dashboard', 'retryPipeline', '412001');
    expect(r.error).toBe(message);
  });

  it('carries the status of a rejected token', async () => {
    const path = '/repos/acme/web-dashboard/actions/runs/412001/rerun';
    fakeGithub({ [path]: { status: 401, body: { message: 'Bad credentials' } } });
    await expect(
      runGithubAction('ghp_bad', 'acme/web-dashboard', 'retryPipeline', '412001'),
    ).resolves.toEqual({ error: 'GitHub rejected the token.', status: 401 });
  });
});
