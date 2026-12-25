import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import { localRuntime, setRuntimeResolver, type HostRuntime } from '@main/host-runtime';

/**
 * The MERGE REQUESTS IPC: which answer a repo gets (no remote, unsupported
 * host, not connected, Git ticked off, or the rows), that the right query
 * goes to the right endpoint with the stored token, and the short cache.
 * The integrations module is stubbed (its token store needs safeStorage);
 * the repos are real, so the origin / origin-HEAD reads are too.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) =>
      handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const integrations = vi.hoisted(() => ({
  auth: null as { token: string; login: string } | null,
  gitTick: true,
  loaded: Promise.resolve() as Promise<void>,
}));
vi.mock('../integrations/integrations', () => ({
  matchRemote: (url: string) =>
    url.includes('gitlab.com')
      ? { provider: 'gitlab', repoPath: 'acme/production-pipeline', webBase: 'https://gitlab.com' }
      : url.includes('github.com')
        ? { provider: 'github', repoPath: 'acme/web-dashboard', webBase: 'https://github.com' }
        : null,
  getIntegrationAuth: () => integrations.auth,
  isCapabilityEnabledForPath: () => integrations.gitTick,
  describeTokenRejection: async () => 'The GitLab token has expired - reconnect.',
  whenIntegrationsLoaded: () => integrations.loaded,
  providerEndpoints: () => ({ host: 'github.com', apiBase: 'https://api.github.com' }),
}));

const { registerMergeRequestsIpc, resetMergeRequestsCache } = await import('./index');

const trusted = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
})();
const foreign = (() => {
  const mainFrame = { url: 'https://evil.example/' };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 2 } };
})();

type Answer = {
  context?: {
    available: boolean;
    reason: string | null;
    login: string | null;
    defaultBranch: string | null;
  };
  items?: { number: number }[];
  error?: string;
};
const list = (payload: unknown, event: unknown = trusted): Promise<Answer> =>
  (handlers.get('mergeRequests:list') as (e: unknown, p: unknown) => Promise<Answer>)(
    event,
    payload,
  );

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });

let root: string;
let dispose: () => void;
const repo = (remote: string | null): string => {
  const dir = mkdtempSync(join(root, 'repo-'));
  git(dir, 'init', '--initial-branch=main');
  if (remote) {
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  }
  return dir;
};

const fetchMock = vi.fn();
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'double0-mr-'));
  dispose = registerMergeRequestsIpc();
});
afterAll(() => {
  dispose();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  resetMergeRequestsCache();
  integrations.auth = { token: 'glpat-test', login: 'emmaw' };
  integrations.gitTick = true;
  integrations.loaded = Promise.resolve();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

const okJson = (data: unknown) =>
  new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('mergeRequests:list', () => {
  it('refuses an untrusted sender and answers no-root without a root', async () => {
    expect(await list({ root: '/x' }, foreign)).toEqual({ error: 'Untrusted sender' });
    expect((await list({})).context?.reason).toBe('no-root');
  });

  it('names why nothing can be listed, without calling the provider', async () => {
    expect((await list({ root: repo(null) })).context?.reason).toBe('no-remote');
    expect((await list({ root: repo('git@example.org:acme/x.git') })).context?.reason).toBe(
      'unsupported-remote',
    );
    integrations.auth = null;
    expect(
      (await list({ root: repo('git@gitlab.com:acme/production-pipeline.git') })).context?.reason,
    ).toBe('not-connected');
    integrations.auth = { token: 'glpat-test', login: 'emmaw' };
    integrations.gitTick = false;
    expect(
      (await list({ root: repo('git@gitlab.com:acme/production-pipeline.git') })).context?.reason,
    ).toBe('capability-off');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("queries GitLab's GraphQL with the stored token and maps the rows", async () => {
    fetchMock.mockResolvedValue(
      okJson({ project: { mergeRequests: { nodes: [{ iid: '241', title: 'fix', author: {} }] } } }),
    );
    const r = await list({ root: repo('git@gitlab.com:acme/production-pipeline.git') });
    expect(r.context).toMatchObject({ available: true, login: 'emmaw', defaultBranch: 'main' });
    expect(r.items?.map((i) => i.number)).toEqual([241]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gitlab.com/api/graphql');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer glpat-test');
    expect(JSON.parse(init.body as string).variables).toEqual({
      fullPath: 'acme/production-pipeline',
    });
  });

  it("queries GitHub's GraphQL by owner and name", async () => {
    fetchMock.mockResolvedValue(
      okJson({ repository: { pullRequests: { nodes: [{ number: 128 }] } } }),
    );
    const r = await list({ root: repo('https://github.com/acme/web-dashboard.git') });
    expect(r.items?.map((i) => i.number)).toEqual([128]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/graphql');
    expect(JSON.parse(init.body as string).variables).toEqual({
      owner: 'acme',
      name: 'web-dashboard',
    });
  });

  it('explains a rejected token instead of a bare 401', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    const r = await list({ root: repo('git@gitlab.com:acme/production-pipeline.git') });
    expect(r.error).toBe('The GitLab token has expired - reconnect.');
  });

  it('answers a repeat ask from the cache, and refetches when told fresh', async () => {
    fetchMock.mockImplementation(async () => okJson({ project: { mergeRequests: { nodes: [] } } }));
    const dir = repo('git@gitlab.com:acme/production-pipeline.git');
    await list({ root: dir });
    await list({ root: dir });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await list({ root: dir, fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  /**
   * A host project's folder is the host's: git must run there. Spawned on
   * this machine it failed on the missing folder and every host repo said
   * "no origin remote" - its scp-style origin included.
   */
  it("reads a host project's origin on the host", async () => {
    const BOX = '/home/emmaw/src/acme';
    const exec = vi.fn(async (_file: string, args: string[], opts?: { cwd?: string }) => {
      expect(opts?.cwd).toBe(BOX);
      return args[0] === 'remote'
        ? { code: 0, stdout: 'build-box:/srv/git/acme.git\n', stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    });
    const host = { ...localRuntime, remote: { hostId: 'build-box' }, exec } as HostRuntime;
    const restore = setRuntimeResolver((p) =>
      p?.startsWith('/home/emmaw/') ? host : localRuntime,
    );
    try {
      expect((await list({ root: BOX })).context?.reason).toBe('unsupported-remote');
      expect(exec).toHaveBeenCalled();
      // The host away: neither "no origin" nor remembered.
      exec.mockRejectedValue(
        Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' }),
      );
      const away = `${BOX}-away`;
      expect((await list({ root: away })).context?.reason).toBe('unreadable');
      exec.mockResolvedValue({
        code: 0,
        stdout: 'git@gitlab.com:acme/production-pipeline.git\n',
        stderr: '',
      });
      fetchMock.mockResolvedValue(okJson({ project: { mergeRequests: { nodes: [] } } }));
      expect((await list({ root: away })).context?.available).toBe(true);
    } finally {
      restore();
    }
  });

  it('waits for the token store to load before deciding there is no account', async () => {
    // At launch the store is still loading: answering then would say "not
    // connected" and cache it for a restored session with Changes open.
    let release!: () => void;
    integrations.loaded = new Promise((r) => (release = r));
    integrations.auth = null;
    fetchMock.mockResolvedValue(okJson({ project: { mergeRequests: { nodes: [] } } }));
    const answer = list({ root: repo('git@gitlab.com:acme/production-pipeline.git') });
    // Long past the two git reads - without the wait the answer is settled.
    await new Promise((r) => setTimeout(r, 400));
    integrations.auth = { token: 'glpat-test', login: 'emmaw' };
    release();
    expect((await answer).context?.available).toBe(true);
  });
});

describe('mergeRequests:create', () => {
  const create = (payload: unknown, event: unknown = trusted): Promise<Record<string, unknown>> =>
    (
      handlers.get('mergeRequests:create') as (
        e: unknown,
        p: unknown,
      ) => Promise<Record<string, unknown>>
    )(event, payload);
  const ask = {
    head: 'export-dialog',
    base: 'main',
    title: 'Add the export dialog',
    description: 'Exports go to one file.',
    draft: true,
  };

  it('opens a GitHub pull request with the stored token', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ number: 129, html_url: 'https://github.com/acme/web-dashboard/pull/129' }),
        { status: 201 },
      ),
    );
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(create({ root, ...ask })).resolves.toEqual({
      number: 129,
      url: 'https://github.com/acme/web-dashboard/pull/129',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/acme/web-dashboard/pulls');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer glpat-test');
    expect(JSON.parse(init.body as string)).toEqual({
      title: 'Add the export dialog',
      head: 'export-dialog',
      base: 'main',
      body: 'Exports go to one file.',
      draft: true,
    });
  });

  it('opens a GitLab merge request, a draft by its title prefix', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          iid: 7,
          web_url: 'https://gitlab.com/acme/production-pipeline/-/merge_requests/7',
        }),
        { status: 201 },
      ),
    );
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    await expect(create({ root, ...ask })).resolves.toMatchObject({ number: 7 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://gitlab.com/api/v4/projects/acme%2Fproduction-pipeline/merge_requests',
    );
    expect(JSON.parse(init.body as string)).toMatchObject({
      source_branch: 'export-dialog',
      title: 'Draft: Add the export dialog',
    });
  });

  it('drops the cached list so the new request shows at once', async () => {
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    fetchMock.mockImplementation(async () => okJson({ project: { mergeRequests: { nodes: [] } } }));
    await list({ root });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ iid: 8, web_url: 'https://gitlab.com/x/-/merge_requests/8' }), {
        status: 201,
      }),
    );
    await create({ root, ...ask });
    await list({ root });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("says the provider's refusal - an existing request, a missing scope, a dead token", async () => {
    const root = repo('https://github.com/acme/web-dashboard.git');
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          errors: [{ message: 'A pull request already exists for acme:export-dialog.' }],
        }),
        { status: 422 },
      ),
    );
    await expect(create({ root, ...ask })).resolves.toEqual({
      error: 'A pull request already exists for acme:export-dialog.',
      code: 'EEXIST',
    });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ message: 'Resource not accessible by personal access token' }),
        {
          status: 403,
        },
      ),
    );
    await expect(create({ root, ...ask })).resolves.toMatchObject({
      code: 'EACCES',
      error: expect.stringContaining('Pull requests: read and write'),
    });
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(create({ root, ...ask })).resolves.toMatchObject({ code: 'EAUTH' });
  });

  it('refuses without asking the provider: untrusted, bad fields, no account, Git off', async () => {
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(create({ root, ...ask }, foreign)).resolves.toMatchObject({ code: 'EACCES' });
    await expect(create({ ...ask })).resolves.toMatchObject({ code: 'EINVAL' });
    await expect(create({ root, ...ask, head: '--force' })).resolves.toMatchObject({
      code: 'EINVAL',
    });
    await expect(create({ root, ...ask, title: '' })).resolves.toMatchObject({ code: 'EINVAL' });
    integrations.auth = null;
    await expect(create({ root, ...ask })).resolves.toMatchObject({ code: 'EUNAVAILABLE' });
    integrations.auth = { token: 'glpat-test', login: 'emmaw' };
    integrations.gitTick = false;
    await expect(create({ root, ...ask })).resolves.toMatchObject({ code: 'EUNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('mergeRequests:branches', () => {
  const branches = (payload: unknown, event: unknown = trusted): Promise<Record<string, unknown>> =>
    (
      handlers.get('mergeRequests:branches') as (
        e: unknown,
        p: unknown,
      ) => Promise<Record<string, unknown>>
    )(event, payload);

  it("lists the remote's branches, its default and the request template", async () => {
    const root = repo('https://github.com/acme/web-dashboard.git');
    writeFileSync(join(root, 'a.txt'), 'a\n');
    mkdirSync(join(root, '.github'));
    writeFileSync(join(root, '.github', 'pull_request_template.md'), '## What\n\n## Why\n');
    git(root, 'add', '.');
    git(
      root,
      '-c',
      'user.name=Emma Wilson',
      '-c',
      'user.email=emmaw@example.com',
      'commit',
      '-m',
      'Start',
    );
    for (const b of ['main', 'release-1.4', 'export-dialog']) {
      git(root, 'update-ref', `refs/remotes/origin/${b}`, 'HEAD');
    }
    await expect(branches({ root })).resolves.toEqual({
      branches: ['export-dialog', 'main', 'release-1.4'],
      defaultBranch: 'main',
      template: '## What\n\n## Why\n',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an untrusted sender and a missing root', async () => {
    await expect(branches({ root: '/x' }, foreign)).resolves.toMatchObject({ code: 'EACCES' });
    await expect(branches({})).resolves.toMatchObject({ code: 'EINVAL' });
  });
});

describe('merging from the panel', () => {
  const SHA = 'b'.repeat(40);
  const call = (channel: string, payload: unknown, event: unknown = trusted) =>
    (handlers.get(channel) as (e: unknown, p: unknown) => Promise<Record<string, unknown>>)(
      event,
      payload,
    );
  const json = (body: unknown, status = 200) =>
    new Response(body === null ? null : JSON.stringify(body), { status });
  const PULL = {
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null,
    node_id: 'PR_kwDOAbc',
    head: { sha: SHA, ref: 'export-dialog', repo: { full_name: 'acme/web-dashboard' } },
    base: { ref: 'main', repo: { full_name: 'acme/web-dashboard' } },
  };
  const REPO = { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: false };
  /** Answers by URL and method, recording every call. */
  function github(over: { pull?: object; mergeStatus?: number } = {}) {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/pulls/12') && method === 'GET') return json({ ...PULL, ...over.pull });
      if (url.endsWith('/repos/acme/web-dashboard') && method === 'GET') return json(REPO);
      if (url.endsWith('/pulls/12/merge')) {
        return over.mergeStatus
          ? json({ message: 'Head branch was modified.' }, over.mergeStatus)
          : json({ merged: true });
      }
      if (method === 'DELETE') return json(null, 204);
      if (url.endsWith('/graphql')) return json({ data: {} });
      return json({ message: 'Not Found' }, 404);
    });
  }
  const sent = (pattern: string, method: string) =>
    fetchMock.mock.calls.filter(
      ([url, init]) => String(url).includes(pattern) && (init as RequestInit)?.method === method,
    );

  it('reads the merge state of a pull request', async () => {
    github();
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(call('mergeRequests:detail', { root, number: 12 })).resolves.toMatchObject({
      headSha: SHA,
      mergeable: true,
      methods: ['merge', 'squash'],
    });
  });

  it('merges at the head shown, then deletes the branch when asked', async () => {
    github();
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', {
        root,
        number: 12,
        method: 'squash',
        sha: SHA,
        deleteBranch: true,
        auto: false,
      }),
    ).resolves.toEqual({ merged: true });
    const [[, init]] = sent('/pulls/12/merge', 'PUT');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      merge_method: 'squash',
      sha: SHA,
    });
    expect(sent('/git/refs/heads/export-dialog', 'DELETE')).toHaveLength(1);
  });

  it('refuses a head that moved since it was shown, sending no merge', async () => {
    github();
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', { root, number: 12, method: 'merge', sha: 'c'.repeat(40) }),
    ).resolves.toMatchObject({ code: 'EMOVED' });
    expect(sent('/merge', 'PUT')).toHaveLength(0);
  });

  it('refuses a method the repository does not allow', async () => {
    github();
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', { root, number: 12, method: 'rebase', sha: SHA }),
    ).resolves.toMatchObject({ code: 'EINVAL' });
    expect(sent('/merge', 'PUT')).toHaveLength(0);
  });

  it("passes on the provider's refusal and never deletes the branch then", async () => {
    github({ mergeStatus: 409 });
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', {
        root,
        number: 12,
        method: 'merge',
        sha: SHA,
        deleteBranch: true,
      }),
    ).resolves.toMatchObject({ code: 'EMOVED' });
    expect(sent('/git/refs', 'DELETE')).toHaveLength(0);
  });

  it('arms auto-merge through GraphQL with the chosen method', async () => {
    github({ pull: { mergeable_state: 'blocked' } });
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', { root, number: 12, method: 'squash', sha: SHA, auto: true }),
    ).resolves.toEqual({ merged: false });
    const [[, init]] = sent('/graphql', 'POST');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.query).toContain('enablePullRequestAutoMerge');
    expect(body.variables).toEqual({ id: 'PR_kwDOAbc', method: 'SQUASH' });
    expect(sent('/merge', 'PUT')).toHaveLength(0);
  });

  it('merges a GitLab merge request with its sha, squash and branch removal', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/merge_requests/7') && method === 'GET') {
        return json({ state: 'opened', sha: SHA, detailed_merge_status: 'mergeable' });
      }
      if (url.endsWith('/projects/acme%2Fproduction-pipeline'))
        return json({ squash_option: 'default_off' });
      if (url.endsWith('/merge_requests/7/merge')) return json({ state: 'merged' });
      return json({}, 404);
    });
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    await expect(
      call('mergeRequests:merge', {
        root,
        number: 7,
        method: 'squash',
        sha: SHA,
        deleteBranch: true,
      }),
    ).resolves.toEqual({ merged: true });
    const [[, init]] = sent('/merge_requests/7/merge', 'PUT');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      sha: SHA,
      squash: true,
      should_remove_source_branch: true,
    });
  });

  it('refuses untrusted senders and bad payloads without calling the provider', async () => {
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(
      call('mergeRequests:merge', { root, number: 12, method: 'merge', sha: SHA }, foreign),
    ).resolves.toMatchObject({ code: 'EACCES' });
    for (const bad of [
      { root, number: 0, method: 'merge', sha: SHA },
      { root, number: 12, method: 'fast-forward', sha: SHA },
      { root, number: 12, method: 'merge', sha: 'HEAD' },
      { root, number: 12, method: 'merge', sha: SHA, auto: 'yes' },
    ]) {
      await expect(call('mergeRequests:merge', bad), JSON.stringify(bad)).resolves.toMatchObject({
        code: 'EINVAL',
      });
    }
    await expect(call('mergeRequests:detail', { root, number: -1 })).resolves.toMatchObject({
      code: 'EINVAL',
    });
    await expect(
      call('mergeRequests:markReady', { root, number: 12 }, foreign),
    ).resolves.toMatchObject({
      code: 'EACCES',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks a GitHub draft ready through GraphQL', async () => {
    github({ pull: { draft: true } });
    const root = repo('https://github.com/acme/web-dashboard.git');
    await expect(call('mergeRequests:markReady', { root, number: 12 })).resolves.toEqual({
      ok: true,
    });
    const [[, init]] = sent('/graphql', 'POST');
    expect(JSON.parse((init as RequestInit).body as string).query).toContain(
      'markPullRequestReadyForReview',
    );
  });
});

describe('the request conversation', () => {
  const DISCUSSION = 'f'.repeat(40);
  const call = (channel: string, payload: unknown, event: unknown = trusted) =>
    (handlers.get(channel) as (e: unknown, p: unknown) => Promise<Record<string, unknown>>)(
      event,
      payload,
    );
  const body = (i = 0) => JSON.parse((fetchMock.mock.calls[i][1] as RequestInit).body as string);

  it("reads a pull request's threads in one GraphQL query", async () => {
    fetchMock.mockResolvedValue(
      okJson({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'PRRT_1',
                  path: 'src/export.ts',
                  line: 3,
                  comments: { nodes: [{ id: 'C1', body: 'Why?', author: { login: 'jamesc' } }] },
                },
              ],
            },
            comments: { nodes: [] },
          },
        },
      }),
    );
    const root = repo('https://github.com/acme/web-dashboard.git');
    const r = await call('mergeRequests:threads', { root, number: 12 });
    expect((r.threads as unknown[]).length).toBe(1);
    expect(body().variables).toEqual({ owner: 'acme', name: 'web-dashboard', number: 12 });
  });

  it('replies, resolves and comments on GitLab through its discussions API', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 201 }));
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    const base = 'https://gitlab.com/api/v4/projects/acme%2Fproduction-pipeline/merge_requests/7';
    await expect(
      call('mergeRequests:writeThread', {
        root,
        kind: 'reply',
        number: 7,
        threadId: DISCUSSION,
        body: 'Fixed in the last commit.',
      }),
    ).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[0][0]).toBe(`${base}/discussions/${DISCUSSION}/notes`);
    expect(body(0)).toEqual({ body: 'Fixed in the last commit.' });
    await call('mergeRequests:writeThread', {
      root,
      kind: 'resolve',
      number: 7,
      threadId: DISCUSSION,
      resolved: true,
    });
    expect(fetchMock.mock.calls[1][0]).toBe(`${base}/discussions/${DISCUSSION}`);
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe('PUT');
    expect(body(1)).toEqual({ resolved: true });
    await call('mergeRequests:writeThread', { root, kind: 'comment', number: 7, body: 'Ready.' });
    expect(fetchMock.mock.calls[2][0]).toBe(`${base}/notes`);
  });

  it('replies and resolves on GitHub through GraphQL, comments through REST', async () => {
    fetchMock.mockImplementation(async () => new Response('{"data":{}}', { status: 200 }));
    const root = repo('https://github.com/acme/web-dashboard.git');
    await call('mergeRequests:writeThread', {
      root,
      kind: 'reply',
      number: 12,
      threadId: 'PRRT_kwDO1',
      body: 'Fixed.',
    });
    expect(body(0).query).toContain('addPullRequestReviewThreadReply');
    expect(body(0).variables).toEqual({ id: 'PRRT_kwDO1', body: 'Fixed.' });
    await call('mergeRequests:writeThread', {
      root,
      kind: 'resolve',
      number: 12,
      threadId: 'PRRT_kwDO1',
      resolved: false,
    });
    expect(body(1).query).toContain('unresolveReviewThread');
    await call('mergeRequests:writeThread', { root, kind: 'comment', number: 12, body: 'Ready.' });
    expect(fetchMock.mock.calls[2][0]).toBe(
      'https://api.github.com/repos/acme/web-dashboard/issues/12/comments',
    );
  });

  it('refuses a foreign thread id, an empty body and an untrusted sender, sending nothing', async () => {
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    for (const bad of [
      { root, kind: 'reply', number: 7, threadId: '../../../projects', body: 'x' },
      { root, kind: 'reply', number: 7, threadId: DISCUSSION, body: '  ' },
      { root, kind: 'resolve', number: 7, threadId: DISCUSSION, resolved: 'yes' },
      { root, kind: 'delete', number: 7, threadId: DISCUSSION },
      { root, kind: 'comment', number: 0, body: 'x' },
    ]) {
      await expect(
        call('mergeRequests:writeThread', bad),
        JSON.stringify(bad),
      ).resolves.toMatchObject({
        code: 'EINVAL',
      });
    }
    await expect(
      call('mergeRequests:writeThread', { root, kind: 'comment', number: 7, body: 'x' }, foreign),
    ).resolves.toMatchObject({ code: 'EACCES' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('GitLab leftovers', () => {
  const call = (channel: string, payload: unknown) =>
    (handlers.get(channel) as (e: unknown, p: unknown) => Promise<Record<string, unknown>>)(
      trusted,
      payload,
    );

  it("cuts each GitLab thread's code from the merge request's diffs", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/discussions')
        ? new Response(
            JSON.stringify([
              {
                id: 'a'.repeat(40),
                notes: [
                  {
                    id: 1,
                    body: 'Why 2?',
                    resolvable: true,
                    position: { new_path: 'src/a.ts', new_line: 2 },
                  },
                ],
              },
            ]),
          )
        : new Response(
            JSON.stringify([
              {
                new_path: 'src/a.ts',
                old_path: 'src/a.ts',
                diff: '@@ -1,2 +1,2 @@\n x\n-y = 1\n+y = 2\n',
              },
            ]),
          ),
    );
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    const r = (await call('mergeRequests:threads', { root, number: 7 })) as {
      threads: { hunk: string | null }[];
    };
    expect(r.threads[0].hunk).toBe('@@ -1,2 +1,2 @@\n x\n-y = 1\n+y = 2');
  });

  it("asks GitLab to rebase a merge request's branch, and never GitHub", async () => {
    fetchMock.mockResolvedValue(new Response('{"rebase_in_progress":true}', { status: 202 }));
    const root = repo('git@gitlab.com:acme/production-pipeline.git');
    await expect(call('mergeRequests:rebase', { root, number: 7 })).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://gitlab.com/api/v4/projects/acme%2Fproduction-pipeline/merge_requests/7/rebase',
    );
    expect(init.method).toBe('PUT');
    fetchMock.mockClear();
    await expect(
      call('mergeRequests:rebase', {
        root: repo('https://github.com/acme/web-dashboard.git'),
        number: 12,
      }),
    ).resolves.toMatchObject({ code: 'EINVAL' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
