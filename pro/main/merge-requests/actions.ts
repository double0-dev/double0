import {
  describeTokenRejection,
  getIntegrationAuth,
  providerEndpoints,
} from '../integrations/integrations';
import { githubGraphqlUrl } from '../demo-github';
import type { MergeRequestsContext } from './model';
import {
  MERGE_METHODS,
  githubMergeBody,
  githubMergeDetail,
  githubMergeEnum,
  gitlabMergeBody,
  gitlabMergeDetail,
  readMergeError,
  undraftTitle,
  type MergeDetail,
  type MergeMethod,
} from './merge';
import {
  GITHUB_THREADS_QUERY,
  isBody,
  isThreadId,
  mapGithubThreads,
  cutHunk,
  mapGitlabThreads,
  type RequestThread,
} from './threads';

/**
 * The write side of the request panel:
 * read a request's merge state, merge it, arm / cancel merge-when-checks-pass,
 * mark a draft ready. Each call is handed a context main resolved itself from
 * the repository's origin - never one from the renderer - and sends the
 * connected account's token, which never leaves main.
 */

const TIMEOUT_MS = 20_000;
type Fail = { error: string; code?: string };
type Ctx = MergeRequestsContext & {
  provider: 'github' | 'gitlab';
  projectRef: string;
  webBase: string;
};

const NO_ACCESS: Record<'github' | 'gitlab', string> = {
  github:
    'The connected GitHub token cannot do this here - a classic token needs the repo scope, a fine-grained one "Pull requests: read and write" and "Contents: read and write".',
  gitlab: 'The connected GitLab token cannot do this here - it needs the api scope.',
};

export function usable(context: MergeRequestsContext): context is Ctx {
  return (
    context.available &&
    (context.provider === 'github' || context.provider === 'gitlab') &&
    !!context.projectRef &&
    !!context.webBase
  );
}

async function call(
  ctx: Ctx,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<{ status: number; json: unknown } | Fail> {
  const auth = getIntegrationAuth(ctx.provider);
  if (!auth)
    return { error: 'Connect the account in Settings › Integrations first.', code: 'EUNAVAILABLE' };
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: ctx.provider === 'github' ? 'application/vnd.github+json' : 'application/json',
        'User-Agent': 'double0-desktop',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { error: 'The provider did not respond in time.', code: 'ETIMEDOUT' };
    }
    return {
      error: err instanceof Error ? err.message : 'Could not reach the provider.',
      code: 'ENET',
    };
  }
  const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401)
    return { error: await describeTokenRejection(ctx.provider), code: 'EAUTH' };
  if (res.status === 403) {
    const said = (json as { message?: unknown } | null)?.message;
    if (ctx.provider === 'gitlab' || /not accessible|permission/i.test(String(said ?? ''))) {
      return { error: NO_ACCESS[ctx.provider], code: 'EACCES' };
    }
  }
  return { status: res.status, json };
}

async function graphql(
  ctx: Ctx,
  query: string,
  variables: Record<string, unknown>,
): Promise<true | Fail> {
  const r = await call(ctx, 'POST', githubGraphqlUrl(), { query, variables });
  if ('error' in r) return r;
  const errors = (r.json as { errors?: { message?: unknown }[] } | null)?.errors;
  if (r.status >= 400 || errors?.length) {
    const said = errors
      ?.map((e) => String(e.message ?? ''))
      .filter(Boolean)
      .join('; ');
    return { error: said || `The provider refused it (HTTP ${r.status}).`, code: 'EPROVIDER' };
  }
  return true;
}

function urls(ctx: Ctx, number: number) {
  if (ctx.provider === 'github') {
    const [owner, repo] = ctx.projectRef.split('/').map(encodeURIComponent);
    const repoUrl = `${providerEndpoints('github').apiBase}/repos/${owner}/${repo}`;
    return { repo: repoUrl, request: `${repoUrl}/pulls/${number}` };
  }
  const project = `${ctx.webBase}/api/v4/projects/${encodeURIComponent(ctx.projectRef)}`;
  return { repo: project, request: `${project}/merge_requests/${number}` };
}

/** The request and its repository, read together. */
async function readBoth(
  ctx: Ctx,
  number: number,
): Promise<{ request: unknown; repo: unknown } | Fail> {
  const u = urls(ctx, number);
  const [request, repo] = await Promise.all([
    call(ctx, 'GET', u.request),
    call(ctx, 'GET', u.repo),
  ]);
  if ('error' in request) return request;
  if (request.status === 404) return { error: 'The request was not found.', code: 'ENOENT' };
  if (request.status >= 400) {
    return { error: `The provider refused (HTTP ${request.status}).`, code: 'EPROVIDER' };
  }
  return { request: request.json, repo: 'error' in repo || repo.status >= 400 ? null : repo.json };
}

export async function readMergeDetail(ctx: Ctx, number: number): Promise<MergeDetail | Fail> {
  const both = await readBoth(ctx, number);
  if ('error' in both) return both;
  const detail =
    ctx.provider === 'github'
      ? githubMergeDetail(both.request, both.repo)
      : gitlabMergeDetail(both.request, both.repo);
  return detail ?? { error: 'The request is no longer open.', code: 'ECLOSED' };
}

export type MergeInput = {
  number: number;
  method: MergeMethod;
  sha: string;
  deleteBranch: boolean;
  /** Arm merge-when-checks-pass instead of merging now. */
  auto: boolean;
};

export function parseMergeInput(p: unknown): MergeInput | Fail {
  const r = (typeof p === 'object' && p !== null ? p : {}) as Record<string, unknown>;
  if (typeof r.number !== 'number' || !Number.isInteger(r.number) || r.number <= 0) {
    return { error: 'Invalid request number.', code: 'EINVAL' };
  }
  if (!MERGE_METHODS.includes(r.method as MergeMethod)) {
    return { error: 'Invalid merge method.', code: 'EINVAL' };
  }
  if (typeof r.sha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(r.sha)) {
    return { error: 'Invalid commit.', code: 'EINVAL' };
  }
  for (const k of ['deleteBranch', 'auto'] as const) {
    if (r[k] !== undefined && typeof r[k] !== 'boolean')
      return { error: 'Invalid request.', code: 'EINVAL' };
  }
  return {
    number: r.number,
    method: r.method as MergeMethod,
    sha: r.sha,
    deleteBranch: r.deleteBranch === true,
    auto: r.auto === true,
  };
}

/**
 * Merge (or arm auto-merge), at the head the panel showed - the provider
 * refuses when the branch moved since. The method must be one the
 * repository allows (read again here). The branch is deleted after a merge
 * only when asked, only our own (never a fork's), and only when the provider
 * does not do it itself.
 */
export async function mergeRequest(
  ctx: Ctx,
  input: MergeInput,
): Promise<{ merged: boolean } | Fail> {
  const both = await readBoth(ctx, input.number);
  if ('error' in both) return both;
  const detail =
    ctx.provider === 'github'
      ? githubMergeDetail(both.request, both.repo)
      : gitlabMergeDetail(both.request, both.repo);
  if (!detail) return { error: 'The request is no longer open.', code: 'ECLOSED' };
  if (!detail.methods.includes(input.method)) {
    return { error: 'This repository does not allow that merge method.', code: 'EINVAL' };
  }
  if (detail.headSha !== input.sha) {
    return {
      error: 'The branch moved since this was shown - look at the new commits, then merge again.',
      code: 'EMOVED',
    };
  }
  const u = urls(ctx, input.number);
  if (ctx.provider === 'github') {
    if (input.auto) {
      const id = (both.request as { node_id?: unknown }).node_id;
      if (typeof id !== 'string')
        return { error: 'The provider did not name the request.', code: 'EPROVIDER' };
      const r = await graphql(
        ctx,
        'mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }',
        { id, method: githubMergeEnum(input.method) },
      );
      return r === true ? { merged: false } : r;
    }
    const r = await call(
      ctx,
      'PUT',
      `${u.request}/merge`,
      githubMergeBody(input.method, input.sha),
    );
    if ('error' in r) return r;
    if (r.status >= 400)
      return {
        error: readMergeError(r.status, r.json),
        code: r.status === 409 ? 'EMOVED' : 'EREFUSED',
      };
    if (input.deleteBranch && detail.deleteBranch.offered) {
      const ref = (both.request as { head?: { ref?: unknown } }).head?.ref;
      if (typeof ref === 'string' && ref) {
        // A failed delete leaves a merged request with its branch: not an error worth undoing.
        await call(
          ctx,
          'DELETE',
          `${u.repo}/git/refs/heads/${ref.split('/').map(encodeURIComponent).join('/')}`,
        );
      }
    }
    return { merged: true };
  }
  const r = await call(
    ctx,
    'PUT',
    `${u.request}/merge`,
    gitlabMergeBody({
      method: input.method,
      sha: input.sha,
      deleteBranch: input.deleteBranch && detail.deleteBranch.offered,
      auto: input.auto,
    }),
  );
  if ('error' in r) return r;
  if (r.status >= 400)
    return {
      error: readMergeError(r.status, r.json),
      code: r.status === 409 ? 'EMOVED' : 'EREFUSED',
    };
  return { merged: !input.auto && (r.json as { state?: unknown } | null)?.state === 'merged' };
}

export async function cancelAutoMerge(ctx: Ctx, number: number): Promise<{ ok: true } | Fail> {
  if (ctx.provider === 'github') {
    const both = await readBoth(ctx, number);
    if ('error' in both) return both;
    const id = (both.request as { node_id?: unknown }).node_id;
    if (typeof id !== 'string')
      return { error: 'The provider did not name the request.', code: 'EPROVIDER' };
    const r = await graphql(
      ctx,
      'mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }',
      { id },
    );
    return r === true ? { ok: true } : r;
  }
  const r = await call(
    ctx,
    'POST',
    `${urls(ctx, number).request}/cancel_merge_when_pipeline_succeeds`,
  );
  if ('error' in r) return r;
  return r.status >= 400
    ? { error: readMergeError(r.status, r.json), code: 'EREFUSED' }
    : { ok: true };
}

/** Out of draft: GitHub's GraphQL mutation; GitLab's title without its `Draft:` marker. */
export async function markReady(ctx: Ctx, number: number): Promise<{ ok: true } | Fail> {
  const both = await readBoth(ctx, number);
  if ('error' in both) return both;
  if (ctx.provider === 'github') {
    const id = (both.request as { node_id?: unknown }).node_id;
    if (typeof id !== 'string')
      return { error: 'The provider did not name the request.', code: 'EPROVIDER' };
    const r = await graphql(
      ctx,
      'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }',
      { id },
    );
    return r === true ? { ok: true } : r;
  }
  const title = String((both.request as { title?: unknown }).title ?? '');
  const r = await call(ctx, 'PUT', urls(ctx, number).request, { title: undraftTitle(title) });
  if ('error' in r) return r;
  return r.status >= 400
    ? { error: readMergeError(r.status, r.json), code: 'EREFUSED' }
    : { ok: true };
}

/** GraphQL with its `data` back (graphql() above only says it went through). */
async function graphqlData(
  ctx: Ctx,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data: unknown } | Fail> {
  const r = await call(ctx, 'POST', githubGraphqlUrl(), { query, variables });
  if ('error' in r) return r;
  const body = r.json as { data?: unknown; errors?: { message?: unknown }[] } | null;
  if (r.status >= 400 || body?.errors?.length) {
    const said = body?.errors
      ?.map((e) => String(e.message ?? ''))
      .filter(Boolean)
      .join('; ');
    return { error: said || `The provider refused it (HTTP ${r.status}).`, code: 'EPROVIDER' };
  }
  return { data: body?.data ?? null };
}

/** The request's review threads and general comments. */
export async function readThreads(
  ctx: Ctx,
  number: number,
): Promise<{ threads: RequestThread[] } | Fail> {
  if (ctx.provider === 'github') {
    const [owner, name] = ctx.projectRef.split('/');
    const r = await graphqlData(ctx, GITHUB_THREADS_QUERY, { owner, name, number });
    return 'error' in r ? r : { threads: mapGithubThreads(r.data) };
  }
  const base = urls(ctx, number).request;
  const [r, diffs] = await Promise.all([
    call(ctx, 'GET', `${base}/discussions?per_page=100`),
    call(ctx, 'GET', `${base}/diffs?per_page=100`),
  ]);
  if ('error' in r) return r;
  if (r.status >= 400)
    return { error: `The provider refused (HTTP ${r.status}).`, code: 'EPROVIDER' };
  const threads = mapGitlabThreads(r.json);
  // GitLab sends a thread's place, not its code: cut it from the file's diff.
  if (!('error' in diffs) && diffs.status < 400 && Array.isArray(diffs.json)) {
    const byPath = new Map<string, string>();
    for (const d of diffs.json as Record<string, unknown>[]) {
      if (typeof d?.diff !== 'string') continue;
      for (const p of [d.new_path, d.old_path]) if (typeof p === 'string') byPath.set(p, d.diff);
    }
    for (const t of threads) {
      const diff = t.path ? byPath.get(t.path) : undefined;
      if (diff && t.line != null) t.hunk = cutHunk(diff, t.line, t.side ?? 'new');
    }
  }
  return { threads };
}

export type ThreadWrite =
  | { kind: 'reply'; number: number; threadId: string; body: string }
  | { kind: 'comment'; number: number; body: string }
  | { kind: 'resolve'; number: number; threadId: string; resolved: boolean };

/** Reply in a thread, comment on the request, or (un)resolve a thread. */
export async function writeThread(ctx: Ctx, w: ThreadWrite): Promise<{ ok: true } | Fail> {
  const done = (r: { status: number; json: unknown } | Fail): { ok: true } | Fail =>
    'error' in r
      ? r
      : r.status >= 400
        ? { error: readMergeError(r.status, r.json), code: 'EREFUSED' }
        : { ok: true };
  const u = urls(ctx, w.number);
  if (ctx.provider === 'github') {
    if (w.kind === 'comment') {
      return done(
        await call(ctx, 'POST', `${u.repo}/issues/${w.number}/comments`, { body: w.body }),
      );
    }
    const r =
      w.kind === 'reply'
        ? await graphql(
            ctx,
            'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { clientMutationId } }',
            { id: w.threadId, body: w.body },
          )
        : await graphql(
            ctx,
            w.resolved
              ? 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { clientMutationId } }'
              : 'mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { clientMutationId } }',
            { id: w.threadId },
          );
    return r === true ? { ok: true } : r;
  }
  if (w.kind === 'comment')
    return done(await call(ctx, 'POST', `${u.request}/notes`, { body: w.body }));
  if (w.kind === 'reply') {
    return done(
      await call(ctx, 'POST', `${u.request}/discussions/${w.threadId}/notes`, { body: w.body }),
    );
  }
  return done(
    await call(ctx, 'PUT', `${u.request}/discussions/${w.threadId}`, { resolved: w.resolved }),
  );
}

/** The renderer's thread write checked field by field. */
export function parseThreadWrite(provider: 'github' | 'gitlab', p: unknown): ThreadWrite | Fail {
  const r = (typeof p === 'object' && p !== null ? p : {}) as Record<string, unknown>;
  if (typeof r.number !== 'number' || !Number.isInteger(r.number) || r.number <= 0) {
    return { error: 'Invalid request number.', code: 'EINVAL' };
  }
  if (r.kind === 'comment') {
    return isBody(r.body) ? { kind: 'comment', number: r.number, body: r.body } : badBody;
  }
  if (!isThreadId(provider, r.threadId)) return { error: 'Invalid thread.', code: 'EINVAL' };
  if (r.kind === 'reply') {
    return isBody(r.body)
      ? { kind: 'reply', number: r.number, threadId: r.threadId, body: r.body }
      : badBody;
  }
  if (r.kind === 'resolve' && typeof r.resolved === 'boolean') {
    return { kind: 'resolve', number: r.number, threadId: r.threadId, resolved: r.resolved };
  }
  return { error: 'Invalid request.', code: 'EINVAL' };
}
const badBody: Fail = { error: 'The comment is empty or too long.', code: 'EINVAL' };

/**
 * GitLab's server-side rebase of the source branch on its target
 * (`PUT /projects/:id/merge_requests/:iid/rebase`) - what `need_rebase`
 * asks for. It runs in the background on GitLab; the bar reads the state
 * again until it is through.
 */
export async function rebaseRequest(ctx: Ctx, number: number): Promise<{ ok: true } | Fail> {
  if (ctx.provider !== 'gitlab')
    return { error: 'Only GitLab rebases a request itself.', code: 'EINVAL' };
  const r = await call(ctx, 'PUT', `${urls(ctx, number).request}/rebase`, {});
  if ('error' in r) return r;
  return r.status >= 400
    ? { error: readMergeError(r.status, r.json), code: 'EREFUSED' }
    : { ok: true };
}
