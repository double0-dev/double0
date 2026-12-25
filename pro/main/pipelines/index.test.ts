import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import type { IpcRegistrar } from '@main/pro-ipc';

/**
 * The pipelines feed: what makes a project's pipelines available at all
 * (a supported remote + a connected provider + the capability ticked), the
 * ref-counted per-window subscription, and the action channels.
 *
 * `resolveContext` shells out to real git, so the fixtures are real repos with
 * real remotes. Everything past that - the GitLab and GitHub APIs, the websocket
 * cable, the token store - is stubbed; those are network, not logic.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
/** Everything main pushed to a renderer, in order. */
const pushed: { wcId: number; channel: string; payload: unknown }[] = [];

const auth = {
  value: { token: 'glpat-test', login: 'emmaw' } as { token: string; login: string } | null,
};
const capability = { pipelines: true };
let onMutated: (() => void) | null = null;
/** What the integration says a 401 meant - the feed shows it verbatim. */
const TOKEN_VERDICT =
  'The GitLab token has expired - create a new one and reconnect in Settings → Integrations.';

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  webContents: {
    fromId: (id: number) => ({
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => pushed.push({ wcId: id, channel, payload }),
    }),
  },
}));

vi.mock('../integrations/integrations', () => ({
  getIntegrationAuth: () => auth.value,
  describeTokenRejection: async () => TOKEN_VERDICT,
  // Per-project scoping lives in integrations.ts (tested there); pipelines
  // only cares whether the gate is open for this working directory.
  isCapabilityEnabledForPath: (_id: string, cap: string) =>
    cap === 'pipelines' ? capability.pipelines : true,
  matchRemote: (url: string) =>
    url.includes('gitlab.com')
      ? { provider: 'gitlab', repoPath: 'acme/production-pipeline', webBase: 'https://gitlab.com' }
      : url.includes('github.com')
        ? { provider: 'github', repoPath: 'acme/api', webBase: 'https://github.com' }
        : null,
  providerEndpoints: () => ({ host: 'github.com', apiBase: 'https://api.github.com' }),
  onIntegrationsMutated: (cb: () => void) => {
    onMutated = cb;
    return () => {
      onMutated = null;
    };
  },
}));

type ListOpts = { first?: number; after?: string | null; ref?: string | null };
type ListPage = {
  pipelines?: unknown[];
  hasNextPage?: boolean;
  cursor?: string | null;
  projectId?: string;
  error?: string;
  status?: number;
};
/** Typed through the generic so `mock.calls[n][3]` is the options bag, without
 * declaring parameters the stub never reads. */
const listGitlabPipelines = vi.fn<
  (token: string, projectRef: string, webBase: string, opts: ListOpts) => Promise<ListPage>
>(async () => ({
  pipelines: [{ id: 'gid://gitlab/Ci::Pipeline/1', status: 'success' }],
  hasNextPage: false,
  cursor: null,
  projectId: 'gid://gitlab/Project/9',
}));
const runGitlabAction = vi.fn(async () => ({ ok: true as const }));
vi.mock('./gitlab', () => ({ listGitlabPipelines, runGitlabAction }));

type GithubOpts = { perPage?: number; page?: string | null; branch?: string | null };
const listGithubRuns = vi.fn<(token: string, repo: string, opts: GithubOpts) => Promise<ListPage>>(
  async () => ({
    pipelines: [{ id: '412001', status: 'failed' }],
    hasNextPage: true,
    cursor: '2',
  }),
);
const runGithubAction = vi.fn(async () => ({ ok: true as const }));
vi.mock('./github', () => ({ listGithubRuns, runGithubAction }));

const cableDispose = vi.fn();
const connectPipelinesCable = vi.fn(() => ({ dispose: cableDispose }));
vi.mock('./cable', () => ({ connectPipelinesCable }));

const { registerPipelinesIpc, disposePipelineFeedsForWindow } = await import('./index');
// The mocked ipcMain has the registrar's shape (`handle` / `removeHandler`):
// the module's own handlers.
const { ipcMain } = await import('electron');

// --- fixtures -----------------------------------------------------------------

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const senderFor = (wcId: number) => ({
  senderFrame: mainFrame,
  sender: { mainFrame, id: wcId },
});

const invoke = async <T = Record<string, unknown>>(
  channel: string,
  payload: unknown,
  wcId = 1,
): Promise<T> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return (await handler(senderFor(wcId), payload)) as T;
};

let root: string;
let dispose: () => void;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });

/** A repo whose `origin` points wherever the test needs it to. */
function repoWithRemote(url: string | null): string {
  const dir = mkdtempSync(join(root, 'repo-'));
  git(dir, 'init', '--initial-branch=main');
  if (url) git(dir, 'remote', 'add', 'origin', url);
  return dir;
}

const GITLAB = 'git@gitlab.com:acme/production-pipeline.git';
const GITHUB = 'git@github.com:acme/api.git';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'double0-pipelines-'));
  dispose = registerPipelinesIpc(ipcMain as unknown as IpcRegistrar);
});

afterAll(() => {
  dispose();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  auth.value = { token: 'glpat-test', login: 'emmaw' };
  capability.pipelines = true;
  pushed.length = 0;
  listGitlabPipelines.mockClear();
  runGitlabAction.mockClear();
  listGithubRuns.mockClear();
  runGithubAction.mockClear();
  connectPipelinesCable.mockClear();
  cableDispose.mockClear();
});

afterEach(() => {
  // Never leave a polling interval behind between tests.
  disposePipelineFeedsForWindow(1);
  disposePipelineFeedsForWindow(2);
});

type Context = {
  provider: string | null;
  projectRef: string | null;
  available: boolean;
  reason: string | null;
};
const contextOf = async (cwd: string | undefined, wcId = 1): Promise<Context> =>
  (await invoke<{ context: Context }>('pipelines:getContext', { root: cwd }, wcId)).context;

// --- what makes pipelines available -------------------------------------------

describe('pipelines:getContext', () => {
  it('is unavailable without a project', async () => {
    expect(await contextOf(undefined)).toMatchObject({ available: false, reason: 'no-root' });
  });

  it('is unavailable for a repo with no remote', async () => {
    expect(await contextOf(repoWithRemote(null))).toMatchObject({
      available: false,
      reason: 'no-remote',
    });
  });

  it('is unavailable for a remote on an unsupported host', async () => {
    expect(await contextOf(repoWithRemote('git@bitbucket.org:acme/api.git'))).toMatchObject({
      available: false,
      reason: 'unsupported-remote',
    });
  });

  it('is unavailable while the provider is not connected', async () => {
    auth.value = null;
    const ctx = await contextOf(repoWithRemote(GITLAB));
    expect(ctx).toMatchObject({ available: false, reason: 'not-connected' });
    // The project is still identified, so the UI can name what it would connect.
    expect(ctx).toMatchObject({ provider: 'gitlab', projectRef: 'acme/production-pipeline' });
  });

  it('is unavailable while the capability is unticked', async () => {
    capability.pipelines = false;
    expect(await contextOf(repoWithRemote(GITLAB))).toMatchObject({
      available: false,
      reason: 'capability-off',
    });
  });

  it('is available with a supported remote, a connection and the tick', async () => {
    expect(await contextOf(repoWithRemote(GITLAB))).toMatchObject({
      available: true,
      reason: null,
      provider: 'gitlab',
      projectRef: 'acme/production-pipeline',
    });
  });

  it('refuses an untrusted sender', async () => {
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    const res = await handlers.get('pipelines:getContext')!(untrusted, { root: '/x' });
    expect(res).toMatchObject({ error: 'Untrusted sender' });
  });
});

// --- subscriptions ------------------------------------------------------------

describe('pipelines:subscribe', () => {
  it('fetches and pushes a snapshot to the subscribing window', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));

    const last = pushed.at(-1)!;
    expect(last.channel).toBe('pipelines:changed');
    expect(last.wcId).toBe(1);
    expect(last.payload).toMatchObject({ root: dir });
    expect(listGitlabPipelines).toHaveBeenCalled();
  });

  it('pushes an empty snapshot without fetching when unavailable', async () => {
    capability.pipelines = false;
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });

    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));
    expect(listGitlabPipelines).not.toHaveBeenCalled();
    const payload = pushed.at(-1)!.payload as { snapshot: { pipelines: unknown[] } };
    expect(payload.snapshot.pipelines).toEqual([]);
  });

  it('ref-counts a second subscribe instead of starting a second feed', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    await invoke('pipelines:subscribe', { root: dir });
    // The second view gets the cached snapshot pushed, not a fresh fetch.
    expect(listGitlabPipelines).toHaveBeenCalledTimes(1);

    // One unsubscribe leaves the feed alive for the remaining view.
    await invoke('pipelines:unsubscribe', { root: dir });
    await invoke('pipelines:refresh', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(2));
  });

  it('drops the feed once the last view unsubscribes', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    await invoke('pipelines:unsubscribe', { root: dir });
    await invoke('pipelines:refresh', { root: dir });
    await new Promise((r) => setTimeout(r, 20));
    expect(listGitlabPipelines).toHaveBeenCalledTimes(1);
  });

  it('keeps each window’s feed separate', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir }, 1);
    await invoke('pipelines:subscribe', { root: dir }, 2);
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(2));

    expect(pushed.filter((p) => p.wcId === 1).length).toBeGreaterThan(0);
    expect(pushed.filter((p) => p.wcId === 2).length).toBeGreaterThan(0);
  });

  it('refuses a subscribe with no root', async () => {
    expect(await invoke('pipelines:subscribe', {})).toMatchObject({ error: 'Bad request' });
  });
});

describe('disposePipelineFeedsForWindow', () => {
  it('drops every feed a closed window owned, and only those', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir }, 1);
    await invoke('pipelines:subscribe', { root: dir }, 2);
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(2));

    disposePipelineFeedsForWindow(1);
    listGitlabPipelines.mockClear();

    await invoke('pipelines:refresh', { root: dir }, 1);
    await invoke('pipelines:refresh', { root: dir }, 2);
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));
  });
});

// --- reads --------------------------------------------------------------------

describe('pipelines:list', () => {
  it('serves the feed’s cached snapshot', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    const { snapshot } = await invoke<{ snapshot: { pipelines: unknown[] } }>('pipelines:list', {
      root: dir,
    });
    expect(snapshot.pipelines).toHaveLength(1);
    // Fresh cache - no extra API call.
    expect(listGitlabPipelines).toHaveBeenCalledTimes(1);
  });

  it('fetches a page directly when paging past the cache', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    await invoke('pipelines:list', { root: dir, cursor: 'CURSOR' });
    expect(listGitlabPipelines).toHaveBeenCalledTimes(2);
    expect(listGitlabPipelines.mock.calls.at(-1)?.[3]).toMatchObject({ after: 'CURSOR' });
  });

  it('fetches directly when filtering by branch', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    await invoke('pipelines:list', { root: dir, ref: 'main' });
    expect(listGitlabPipelines.mock.calls.at(-1)?.[3]).toMatchObject({ ref: 'main' });
  });

  it('returns an empty snapshot for an unavailable project', async () => {
    capability.pipelines = false;
    const { snapshot } = await invoke<{ snapshot: { pipelines: unknown[] } }>('pipelines:list', {
      root: repoWithRemote(GITLAB),
    });
    expect(snapshot.pipelines).toEqual([]);
    expect(listGitlabPipelines).not.toHaveBeenCalled();
  });

  it('surfaces an API error while keeping the shape', async () => {
    listGitlabPipelines.mockResolvedValueOnce({ error: '401 Unauthorized' } as never);
    const { snapshot } = await invoke<{ snapshot: { error: string | null; live: string } }>(
      'pipelines:list',
      { root: repoWithRemote(GITLAB), cursor: 'X' },
    );
    expect(snapshot.error).toBe('401 Unauthorized');
    expect(snapshot.live).toBe('error');
  });

  it('lets the integration explain a rejected token', async () => {
    listGitlabPipelines.mockResolvedValueOnce({ error: 'GitLab rejected the token.', status: 401 });
    const { snapshot } = await invoke<{ snapshot: { error: string | null; live: string } }>(
      'pipelines:list',
      { root: repoWithRemote(GITLAB), cursor: 'X' },
    );
    expect(snapshot.error).toBe(TOKEN_VERDICT);
    expect(snapshot.live).toBe('error');
  });
});

describe('a failing refresh', () => {
  it('marks the feed errored but keeps the rows on screen', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));

    listGitlabPipelines.mockResolvedValueOnce({ error: 'network down' } as never);
    await invoke('pipelines:refresh', { root: dir });

    await vi.waitFor(() => {
      const snap = (pushed.at(-1)!.payload as { snapshot: { error: string | null } }).snapshot;
      expect(snap.error).toBe('network down');
    });
    const snap = (pushed.at(-1)!.payload as { snapshot: { pipelines: unknown[]; live: string } })
      .snapshot;
    expect(snap.pipelines).toHaveLength(1); // stale rows survive
    expect(snap.live).toBe('error');
  });

  it("puts the integration's explanation of a rejected token on the banner", async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));

    listGitlabPipelines.mockResolvedValueOnce({ error: 'GitLab rejected the token.', status: 401 });
    await invoke('pipelines:refresh', { root: dir });

    await vi.waitFor(() => {
      const snap = (pushed.at(-1)!.payload as { snapshot: { error: string | null } }).snapshot;
      expect(snap.error).toBe(TOKEN_VERDICT);
    });
  });
});

// --- actions ------------------------------------------------------------------

describe('the action channels', () => {
  const CASES: [channel: string, action: string][] = [
    ['pipelines:retry', 'retryPipeline'],
    ['pipelines:cancel', 'cancelPipeline'],
    ['pipelines:playJob', 'playJob'],
    ['pipelines:retryJob', 'retryJob'],
    ['pipelines:cancelJob', 'cancelJob'],
  ];

  it.each(CASES)('%s runs %s', async (channel, action) => {
    const dir = repoWithRemote(GITLAB);
    const res = await invoke(channel, { root: dir, id: 'gid://gitlab/Ci::Pipeline/1' });
    expect(res).toMatchObject({ ok: true });
    expect(runGitlabAction).toHaveBeenCalledWith(
      'glpat-test',
      action,
      'gid://gitlab/Ci::Pipeline/1',
    );
  });

  it('refetches the affected root after a successful action', async () => {
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    await invoke('pipelines:retry', { root: dir, id: 'gid://gitlab/Ci::Pipeline/1' });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(2));
  });

  it('does not refetch when the action failed', async () => {
    runGitlabAction.mockResolvedValueOnce({ error: 'forbidden' } as never);
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    const res = await invoke('pipelines:retry', { root: dir, id: 'x' });
    expect(res).toMatchObject({ error: 'forbidden' });
    await new Promise((r) => setTimeout(r, 20));
    expect(listGitlabPipelines).toHaveBeenCalledTimes(1);
  });

  it('explains a rejected token on an action, without leaking the status', async () => {
    runGitlabAction.mockResolvedValueOnce({
      error: 'GitLab rejected the token.',
      status: 401,
    } as never);
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    const res = await invoke('pipelines:retry', { root: dir, id: 'x' });
    expect(res).toEqual({ error: TOKEN_VERDICT });
  });

  it('refuses an action on an unavailable project', async () => {
    capability.pipelines = false;
    const res = await invoke<{ error?: string }>('pipelines:retry', {
      root: repoWithRemote(GITLAB),
      id: 'x',
    });
    expect(res.error).toContain('not available');
    expect(runGitlabAction).not.toHaveBeenCalled();
  });

  it('refuses an action while GitLab is disconnected', async () => {
    auth.value = null;
    const res = await invoke<{ error?: string }>('pipelines:retry', {
      root: repoWithRemote(GITLAB),
      id: 'x',
    });
    expect(res.error).toBeTruthy();
    expect(runGitlabAction).not.toHaveBeenCalled();
  });

  it('refuses an action with no id', async () => {
    expect(await invoke('pipelines:retry', { root: repoWithRemote(GITLAB) })).toMatchObject({
      error: 'Bad request',
    });
  });

  it('retries the whole pipeline for "re-run failed jobs" on GitLab', async () => {
    // GitLab's pipeline retry only re-runs what failed - the one action that
    // means the same thing there.
    const res = await invoke('pipelines:retryFailed', { root: repoWithRemote(GITLAB), id: 'p1' });
    expect(res).toMatchObject({ ok: true });
    expect(runGitlabAction).toHaveBeenCalledWith('glpat-test', 'retryPipeline', 'p1');
  });
});

// --- GitHub Actions -------------------------------------------------------------

describe('a GitHub project', () => {
  it('is available with the same three conditions', async () => {
    expect(await contextOf(repoWithRemote(GITHUB))).toMatchObject({
      available: true,
      provider: 'github',
      projectRef: 'acme/api',
    });
  });

  it('feeds from GitHub Actions runs and polls - no socket', async () => {
    const dir = repoWithRemote(GITHUB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(pushed.length).toBeGreaterThan(0));

    expect(listGithubRuns).toHaveBeenCalledWith('glpat-test', 'acme/api', {
      perPage: 30,
      page: null,
      branch: null,
    });
    expect(listGitlabPipelines).not.toHaveBeenCalled();
    const snapshot = (pushed.at(-1)!.payload as { snapshot: Record<string, unknown> }).snapshot;
    expect(snapshot).toMatchObject({ live: 'polling', hasNextPage: true, cursor: '2' });
    // The GitLab cable must never be opened for a GitHub repo.
    expect(connectPipelinesCable).not.toHaveBeenCalled();
  });

  it('pages by the run page number and filters by branch', async () => {
    const dir = repoWithRemote(GITHUB);
    await invoke('pipelines:list', { root: dir, cursor: '2', ref: 'main' });
    expect(listGithubRuns.mock.calls.at(-1)?.[2]).toEqual({
      perPage: 30,
      page: '2',
      branch: 'main',
    });
  });

  it('lets the integration explain a rejected token', async () => {
    listGithubRuns.mockResolvedValueOnce({ error: 'GitHub rejected the token.', status: 401 });
    const { snapshot } = await invoke<{ snapshot: { error: string } }>('pipelines:list', {
      root: repoWithRemote(GITHUB),
      cursor: '2',
    });
    expect(snapshot.error).toBe(TOKEN_VERDICT);
  });

  const CASES: [channel: string, action: string][] = [
    ['pipelines:retry', 'retryPipeline'],
    ['pipelines:retryFailed', 'retryFailed'],
    ['pipelines:cancel', 'cancelPipeline'],
    ['pipelines:retryJob', 'retryJob'],
  ];

  it.each(CASES)('%s runs the GitHub %s against the repo', async (channel, action) => {
    const res = await invoke(channel, { root: repoWithRemote(GITHUB), id: '412001' });
    expect(res).toMatchObject({ ok: true });
    expect(runGithubAction).toHaveBeenCalledWith('glpat-test', 'acme/api', action, '412001');
    expect(runGitlabAction).not.toHaveBeenCalled();
  });

  it('names GitHub when it is not connected', async () => {
    auth.value = null;
    const res = await invoke<{ error?: string }>('pipelines:retry', {
      root: repoWithRemote(GITHUB),
      id: '412001',
    });
    expect(res.error).toBeTruthy();
    expect(runGithubAction).not.toHaveBeenCalled();
  });
});

// --- reacting to the integration changing -------------------------------------

describe('when the integration changes', () => {
  it('re-scopes live feeds', async () => {
    // Unticking the capability in Settings must stop a running feed and clear
    // its rows, without the renderer having to re-subscribe.
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalledTimes(1));

    capability.pipelines = false;
    onMutated?.();

    await vi.waitFor(() => {
      const snap = (pushed.at(-1)!.payload as { snapshot: { context: Context } }).snapshot;
      expect(snap.context.available).toBe(false);
    });
    const snap = (pushed.at(-1)!.payload as { snapshot: { pipelines: unknown[] } }).snapshot;
    expect(snap.pipelines).toEqual([]);
  });

  it('starts fetching again when the capability comes back', async () => {
    capability.pipelines = false;
    const dir = repoWithRemote(GITLAB);
    await invoke('pipelines:subscribe', { root: dir });
    await new Promise((r) => setTimeout(r, 10));
    expect(listGitlabPipelines).not.toHaveBeenCalled();

    capability.pipelines = true;
    onMutated?.();
    await vi.waitFor(() => expect(listGitlabPipelines).toHaveBeenCalled());
  });
});

describe('pipelines:jobLog', () => {
  it("reads a GitLab job's trace with the stored token, cleaned for the agent", async () => {
    const fetchMock = vi.fn(async () => new Response('\x1b[31mError: boom\x1b[0m\n'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const r = await invoke('pipelines:jobLog', {
        root: repoWithRemote(GITLAB),
        id: 'gid://gitlab/Ci::Build/4411',
      });
      expect(r).toEqual({ log: 'Error: boom', truncated: false });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(
        'https://gitlab.com/api/v4/projects/acme%2Fproduction-pipeline/jobs/4411/trace',
      );
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer glpat-test');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses an untrusted sender, a foreign job id and a project without pipelines', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const handler = handlers.get('pipelines:jobLog')!;
      const evil = { senderFrame: { url: 'https://evil.example/' }, sender: { id: 9 } };
      await expect(
        handler(evil, { root: repoWithRemote(GITLAB), id: '4411' }),
      ).resolves.toMatchObject({ code: 'EACCES' });
      await expect(
        invoke('pipelines:jobLog', { root: repoWithRemote(GITHUB), id: '../../../user' }),
      ).resolves.toMatchObject({ code: 'EINVAL' });
      await expect(invoke('pipelines:jobLog', { id: '4411' })).resolves.toMatchObject({
        code: 'EINVAL',
      });
      capability.pipelines = false;
      await expect(
        invoke('pipelines:jobLog', { root: repoWithRemote(GITLAB), id: '4411' }),
      ).resolves.toMatchObject({ code: 'EUNAVAILABLE' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
