import type { IpcRegistrar } from '@main/pro-ipc';
import { ipcMain } from 'electron';
import { NO_PROMPT_ENV, runtimeFor, runtimeReady } from '@main/host-runtime';
import { isTrustedSender } from '@main/ipc-util';
import {
  describeTokenRejection,
  getIntegrationAuth,
  providerEndpoints,
  isCapabilityEnabledForPath,
  matchRemote,
  whenIntegrationsLoaded,
} from '../integrations/integrations';
import {
  GITHUB_PULL_REQUESTS_QUERY,
  GITLAB_MERGE_REQUESTS_QUERY,
  githubRepoVars,
  mapGithubPullRequests,
  mapGitlabMergeRequests,
  parseDefaultBranch,
  type MergeRequest,
  type MergeRequestsContext,
} from './model';
import { githubGraphqlUrl } from '../demo-github';
import { readRequestTemplate } from '../ship/request-template';
import {
  cancelAutoMerge,
  markReady,
  mergeRequest,
  parseMergeInput,
  parseThreadWrite,
  rebaseRequest,
  readMergeDetail,
  readThreads,
  writeThread,
  usable,
} from './actions';
import {
  githubCreateRequest,
  gitlabCreateRequest,
  parseCreateInput,
  readCreateError,
  readCreated,
  type CreatedRequest,
} from './create';

export type { MergeRequest, MergeRequestsContext, PipelineState, ReviewState } from './model';

/**
 * The Changes dock's MERGE REQUESTS section:
 * the repo's open merge requests (GitLab) or pull requests (GitHub) through
 * the connected account - one GraphQL request each, so a row's reviewers,
 * approvals, pipeline and stats arrive together. Stateless request/answer:
 * the renderer asks while the Changes tool is open (on open, on focus, every
 * 60 s, after fetch/push). A short per-root cache keeps a burst of asks from
 * two windows down to one request; the token never leaves main.
 */

const FRESH_MS = 15_000;
const TIMEOUT_MS = 20_000;

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

type Answer = { context: MergeRequestsContext; items?: MergeRequest[]; error?: string };

const cache = new Map<string, { at: number; answer: Answer }>();

/** Test seam. */
export function resetMergeRequestsCache(): void {
  cache.clear();
}

/**
 * git at `cwd` on the machine it lives on (`runtimeFor`): a host project's
 * folder is the host's - spawned here, the run failed on the missing folder
 * and every host repo read as "no origin remote". Null = it could not run
 * (the host is away, git is missing).
 */
async function runGit(args: string[], cwd: string): Promise<{ code: number; out: string } | null> {
  await runtimeReady();
  try {
    const r = await runtimeFor(cwd).exec('git', args, { cwd, overlayEnv: NO_PROMPT_ENV });
    return { code: r.code, out: r.stdout };
  } catch {
    return null;
  }
}

export async function resolveMergeRequestsContext(root: string): Promise<MergeRequestsContext> {
  // The token store loads after launch; asking before it lands would answer
  // "not connected" (and cache it) for a session restored with Changes open.
  await whenIntegrationsLoaded();
  const none: MergeRequestsContext = {
    provider: null,
    available: false,
    reason: 'no-remote',
    login: null,
    webBase: null,
    projectRef: null,
    defaultBranch: null,
  };
  const remote = await runGit(['remote', 'get-url', 'origin'], root);
  if (!remote) return { ...none, reason: 'unreadable' };
  if (remote.code !== 0 || !remote.out.trim()) return none;
  const match = matchRemote(remote.out.trim());
  if (!match) return { ...none, reason: 'unsupported-remote' };
  const head = await runGit(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], root);
  const headBranch = head?.code === 0 ? parseDefaultBranch(head.out) : null;
  const base = {
    ...none,
    provider: match.provider,
    webBase: match.webBase,
    projectRef: match.repoPath,
    defaultBranch: headBranch,
  };
  const auth = getIntegrationAuth(match.provider);
  if (!auth) return { ...base, reason: 'not-connected' };
  if (!isCapabilityEnabledForPath(match.provider, 'git', root)) {
    return { ...base, login: auth.login, reason: 'capability-off' };
  }
  return { ...base, login: auth.login, available: true, reason: null };
}

async function graphql(
  url: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data?: unknown; error?: string; status?: number }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'double0-desktop',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401) return { error: 'The token was rejected.', status: 401 };
    const json = (await res.json().catch(() => null)) as {
      data?: unknown;
      errors?: { message?: unknown }[];
    } | null;
    if (!res.ok || !json)
      return { error: `Request failed (HTTP ${res.status}).`, status: res.status };
    if (json.errors?.length) {
      const message = json.errors
        .map((e) => (typeof e?.message === 'string' ? e.message : ''))
        .filter(Boolean)
        .join('; ');
      return { error: message || 'The query failed.' };
    }
    return { data: json.data };
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { error: 'The provider did not respond in time.' };
    }
    return { error: err instanceof Error ? err.message : 'Could not reach the provider.' };
  }
}

export async function listMergeRequests(root: string): Promise<Answer> {
  const context = await resolveMergeRequestsContext(root);
  if (!context.available || !context.provider || !context.projectRef || !context.webBase) {
    return { context };
  }
  const auth = getIntegrationAuth(context.provider);
  if (!auth) return { context: { ...context, available: false, reason: 'not-connected' } };
  let r: { data?: unknown; error?: string; status?: number };
  if (context.provider === 'github') {
    const vars = githubRepoVars(context.projectRef);
    if (!vars) return { context, error: 'Unrecognised repository path.' };
    r = await graphql(githubGraphqlUrl(), auth.token, GITHUB_PULL_REQUESTS_QUERY, vars);
  } else {
    r = await graphql(`${context.webBase}/api/graphql`, auth.token, GITLAB_MERGE_REQUESTS_QUERY, {
      fullPath: context.projectRef,
    });
  }
  if (r.error) {
    const error = r.status === 401 ? await describeTokenRejection(context.provider) : r.error;
    return { context, error };
  }
  const items =
    context.provider === 'github'
      ? mapGithubPullRequests(r.data)
      : mapGitlabMergeRequests(r.data, context.webBase);
  return { context, items };
}

/**
 * The branches a new request can target: the remote's own (`origin/*` as
 * this clone last fetched them), no provider call. Null = git could not run.
 */
export async function listTargetBranches(
  root: string,
): Promise<{ branches: string[]; defaultBranch: string | null; template: string | null } | null> {
  const [refs, head] = await Promise.all([
    runGit(['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin'], root),
    runGit(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], root),
  ]);
  if (!refs || refs.code !== 0) return null;
  const branches = refs.out
    .split('\n')
    .map((b) => b.trim())
    .filter((b) => b && b !== 'HEAD')
    .sort((a, b) => a.localeCompare(b));
  return {
    branches,
    defaultBranch: head?.code === 0 ? parseDefaultBranch(head.out) : null,
    template: await readRequestTemplate(root).catch(() => null),
  };
}

const NO_ACCESS: Record<'github' | 'gitlab', string> = {
  github:
    'The connected GitHub token cannot open pull requests here - a classic token needs the repo scope, a fine-grained one "Pull requests: read and write".',
  gitlab: 'The connected GitLab token cannot open merge requests here - it needs the api scope.',
};

/** Open a request for `head` against `base` through the connected account. */
export async function createMergeRequest(
  root: string,
  payload: unknown,
): Promise<CreatedRequest | { error: string; code?: string }> {
  const input = parseCreateInput(payload);
  if ('error' in input) return { ...input, code: 'EINVAL' };
  // The context is read again here - never one the renderer holds.
  const context = await resolveMergeRequestsContext(root);
  if (!context.available || !context.provider || !context.projectRef || !context.webBase) {
    return {
      error:
        context.reason === 'not-connected'
          ? 'Connect the account in Settings › Integrations first.'
          : context.reason === 'capability-off'
            ? 'Git is switched off for this project in Settings › Integrations.'
            : 'This repository is not on a connected GitHub or GitLab account.',
      code: 'EUNAVAILABLE',
    };
  }
  const auth = getIntegrationAuth(context.provider);
  if (!auth)
    return { error: 'Connect the account in Settings › Integrations first.', code: 'EUNAVAILABLE' };
  const req =
    context.provider === 'github'
      ? githubCreateRequest(providerEndpoints('github').apiBase, context.projectRef, input)
      : gitlabCreateRequest(context.webBase, context.projectRef, input);
  if (!req) return { error: 'Unrecognised repository path.', code: 'EINVAL' };
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
        Accept: context.provider === 'github' ? 'application/vnd.github+json' : 'application/json',
        'User-Agent': 'double0-desktop',
      },
      body: JSON.stringify(req.body),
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
  const json: unknown = await res.json().catch(() => null);
  if (res.status === 401) {
    return { error: await describeTokenRejection(context.provider), code: 'EAUTH' };
  }
  if (!res.ok) {
    const said = readCreateError(context.provider, res.status, json);
    if (
      res.status === 403 &&
      (context.provider === 'gitlab' || /not accessible|permission/i.test(said))
    ) {
      return { error: NO_ACCESS[context.provider], code: 'EACCES' };
    }
    return { error: said, code: res.status === 409 || res.status === 422 ? 'EEXIST' : 'EPROVIDER' };
  }
  const created = readCreated(context.provider, json);
  return (
    created ?? { error: 'The provider answered, but not with a new request.', code: 'EPROVIDER' }
  );
}

const CHANNELS = [
  'mergeRequests:list',
  'mergeRequests:branches',
  'mergeRequests:create',
  'mergeRequests:detail',
  'mergeRequests:merge',
  'mergeRequests:cancelAutoMerge',
  'mergeRequests:markReady',
  'mergeRequests:rebase',
  'mergeRequests:threads',
  'mergeRequests:writeThread',
] as const;

/** The context for a write, resolved here from the repository's origin, or why there is none. */
async function writableContext(
  root: unknown,
): Promise<
  { root: string; ctx: Parameters<typeof readMergeDetail>[0] } | { error: string; code: string }
> {
  if (!isNonEmptyStr(root)) return { error: 'Invalid repository.', code: 'EINVAL' };
  const context = await resolveMergeRequestsContext(root);
  if (!usable(context)) {
    return {
      error:
        context.reason === 'capability-off'
          ? 'Git is switched off for this project in Settings › Integrations.'
          : 'Connect the account in Settings › Integrations first.',
      code: 'EUNAVAILABLE',
    };
  }
  return { root, ctx: context };
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

export function registerMergeRequestsIpc(ipc: IpcRegistrar = ipcMain): () => void {
  // `fresh: true` skips the cache (the renderer's refresh after a fetch/push).
  ipc.handle('mergeRequests:list', async (e, payload: { root?: unknown; fresh?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (!isNonEmptyStr(payload?.root)) {
      const context: MergeRequestsContext = {
        provider: null,
        available: false,
        reason: 'no-root',
        login: null,
        webBase: null,
        projectRef: null,
        defaultBranch: null,
      };
      return { context };
    }
    const root = payload.root;
    const hit = cache.get(root);
    if (payload.fresh !== true && hit && Date.now() - hit.at < FRESH_MS) return hit.answer;
    const answer = await listMergeRequests(root);
    // A host that is away is asked again next time, never remembered.
    if (answer.context.reason !== 'unreadable') cache.set(root, { at: Date.now(), answer });
    if (cache.size > 64) cache.delete(cache.keys().next().value as string);
    return answer;
  });

  ipc.handle('mergeRequests:branches', async (e, payload: { root?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    if (!isNonEmptyStr(payload?.root)) return { error: 'Invalid repository.', code: 'EINVAL' };
    const answer = await listTargetBranches(payload.root);
    return answer ?? { error: 'Could not read the branches.', code: 'EGIT' };
  });

  // A request is written once per click: never cached, and the list is asked
  // fresh after it (the new row).
  ipc.handle('mergeRequests:create', async (e, payload: { root?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    if (!isNonEmptyStr(payload?.root)) return { error: 'Invalid repository.', code: 'EINVAL' };
    const answer = await createMergeRequest(payload.root, payload);
    if (!('error' in answer)) cache.delete(payload.root);
    return answer;
  });

  // The merge bar: the request's merge
  // state, then the writes. Every write drops the root's cached list.
  ipc.handle('mergeRequests:detail', async (e, payload: { root?: unknown; number?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    if (!isNumber(payload?.number)) return { error: 'Invalid request number.', code: 'EINVAL' };
    const w = await writableContext(payload.root);
    if ('error' in w) return w;
    return readMergeDetail(w.ctx, payload.number);
  });

  ipc.handle('mergeRequests:merge', async (e, payload: { root?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    const input = parseMergeInput(payload);
    if ('error' in input) return input;
    const w = await writableContext(payload?.root);
    if ('error' in w) return w;
    const r = await mergeRequest(w.ctx, input);
    cache.delete(w.root);
    return r;
  });

  for (const [channel, act] of [
    ['mergeRequests:cancelAutoMerge', cancelAutoMerge],
    ['mergeRequests:markReady', markReady],
    ['mergeRequests:rebase', rebaseRequest],
  ] as const) {
    ipc.handle(channel, async (e, payload: { root?: unknown; number?: unknown }) => {
      if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
      if (!isNumber(payload?.number)) return { error: 'Invalid request number.', code: 'EINVAL' };
      const w = await writableContext(payload.root);
      if ('error' in w) return w;
      const r = await act(w.ctx, payload.number);
      cache.delete(w.root);
      return r;
    });
  }

  // The panel's conversation.
  ipc.handle('mergeRequests:threads', async (e, payload: { root?: unknown; number?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    if (!isNumber(payload?.number)) return { error: 'Invalid request number.', code: 'EINVAL' };
    const w = await writableContext(payload.root);
    if ('error' in w) return w;
    return readThreads(w.ctx, payload.number);
  });

  ipc.handle('mergeRequests:writeThread', async (e, payload: { root?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
    const w = await writableContext(payload?.root);
    if ('error' in w) return w;
    const write = parseThreadWrite(w.ctx.provider, payload);
    if ('error' in write) return write;
    return writeThread(w.ctx, write);
  });

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
    cache.clear();
  };
}
