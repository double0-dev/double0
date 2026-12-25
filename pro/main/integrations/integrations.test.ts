import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';

/**
 * integrations.ts owns the connected GitHub/GitLab accounts: the encrypted
 * token store, the capability gates and the git env those feed.
 *
 * Electron is stubbed - `safeStorage` stands in for the OS keychain and
 * `net.fetch` for the provider APIs - but the store really is written to a temp
 * userData dir, so "is the token encrypted at rest" is a real assertion.
 */

// `@electron-toolkit/utils` reaches for the real (CommonJS) electron binding
// from inside node_modules, where the `electron` mock below does not reach.
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const USER_DATA = mkdtempSync(join(tmpdir(), 'double0-integrations-'));

/** Captured ipcMain handlers, so the tests can invoke the real ones. */
const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();

/** Toggles for the faked keychain. */
const encryptionAvailable = { value: true };
const decryptThrows = { value: false };

/** Queued provider-API replies, consumed in order by net.fetch. */
const apiResponses: { status: number; json: unknown }[] = [];

/**
 * What GitLab's `/personal_access_tokens/self` answers - served by URL rather
 * than from the queue, so the token check inside every connect never shifts
 * the replies a test lined up for the calls after it.
 */
const tokenInfoOk = () => ({ status: 200, json: { scopes: ['api'], expires_at: null } });
const tokenInfo: { value: { status: number; json: unknown } } = { value: tokenInfoOk() };

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA, isPackaged: false },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    on: vi.fn(),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => encryptionAvailable.value,
    // A reversible stand-in for the real keychain: enough to prove the token is
    // not stored in the clear, and to simulate a blob that stops decrypting.
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => {
      if (decryptThrows.value) throw new Error('keychain entry changed');
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('not our ciphertext');
      return s.slice(4);
    },
  },
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

/**
 * `registerIntegrationsIpc` kicks off `refreshProjectScopes()`, which lazily
 * imports the database to read the project list. Left unmocked that boots a
 * REAL embedded PGlite into the temp userData dir - slow, and its async
 * filesystem work outlives the tests, so `afterAll`'s rmSync pulls the data dir
 * out from under it and the resulting ENOENT surfaces as an unhandled
 * rejection (and, depending on timing, perturbs module state mid-test: this is
 * what made the token-unreadable case fail at random).
 *
 * Nothing here asserts on project scopes, so an empty project list is all the
 * fidelity these tests need.
 */
const dbFixture = vi.hoisted(() => ({
  projects: [] as { id: string; path: string | null }[],
}));
vi.mock('@main/db/client', () => ({
  getDb: async () => ({
    select: () => ({
      // The schema mocks below make the two tables distinguishable by shape.
      from: async (table: Record<string, unknown>) =>
        'projectId' in table ? [] : dbFixture.projects,
    }),
  }),
}));
vi.mock('@main/db/schema', () => ({
  projects: { id: 'id', path: 'path' },
  agentSessions: { projectId: 'projectId', worktreePath: 'worktreePath', rootPath: 'rootPath' },
}));

// The provider APIs are reached through the GLOBAL fetch (see apiFetch), not
// electron's net module.
vi.stubGlobal(
  'fetch',
  vi.fn(async (url: string) => {
    const next = url.endsWith('/personal_access_tokens/self')
      ? tokenInfo.value
      : (apiResponses.shift() ?? { status: 200, json: {} });
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      json: async () => next.json,
      text: async () => JSON.stringify(next.json),
    };
  }),
);

const {
  SUPPORTED_CAPABILITIES,
  describeTokenRejection,
  getIntegrationAuth,
  getIntegrationsGitEnv,
  GIT_AUTH_SCRIPTS,
  isCapabilityEnabledForPath,
  matchRemote,
  refreshProjectScopes,
  registerIntegrationsIpc,
  syncCommitIdentities,
  whenIntegrationsLoaded,
} = await import('./integrations');

/**
 * Re-read the stores from disk. `registerIntegrationsIpc()` is the only entry
 * point that loads them, and re-invoking it simply overwrites the handler
 * registrations in the Map above - so it doubles as "restart the app".
 */
async function reloadStores(): Promise<void> {
  registerIntegrationsIpc();
  await vi.waitFor(() => expect(handlers.has('integrations:get')).toBe(true));
  // `integrations:get` answers from the cache without waiting for the store
  // read behind register(). A fixed sleep here (10 ms) held on an idle
  // machine and not on the loaded release runner, where the assertions read
  // the cleared cache - or the previous case's late read landed on this one
  // (v0.2.2's check job, 2026-09-16). Wait for the read itself.
  await whenIntegrationsLoaded();
}

describe('matchRemote - GitHub', () => {
  it('reads an SCP-style ssh remote', () => {
    expect(matchRemote('git@github.com:acme/production-pipeline.git')).toEqual({
      provider: 'github',
      repoPath: 'acme/production-pipeline',
      webBase: 'https://github.com',
    });
  });

  it('reads an https remote', () => {
    expect(matchRemote('https://github.com/acme/production-pipeline.git')).toMatchObject({
      provider: 'github',
      repoPath: 'acme/production-pipeline',
    });
  });

  it('reads an ssh:// URL, port and all', () => {
    expect(matchRemote('ssh://git@github.com:22/acme/production-pipeline.git')).toMatchObject({
      provider: 'github',
      repoPath: 'acme/production-pipeline',
    });
  });

  it('strips a token embedded in an https remote', () => {
    // Some CI checkouts bake credentials into the URL; the repo path must come
    // out clean (and the token must not end up in repoPath).
    const match = matchRemote('https://ghp_secret@github.com/acme/production-pipeline.git');
    expect(match?.repoPath).toBe('acme/production-pipeline');
    expect(JSON.stringify(match)).not.toContain('ghp_secret');
  });
});

describe('matchRemote - GitLab', () => {
  it('reads an SCP-style ssh remote', () => {
    expect(matchRemote('git@gitlab.com:acme/production-pipeline.git')).toEqual({
      provider: 'gitlab',
      repoPath: 'acme/production-pipeline',
      webBase: 'https://gitlab.com',
    });
  });

  it('keeps nested subgroups in the project path', () => {
    // GitLab paths can nest arbitrarily; truncating to owner/repo would address
    // the wrong project.
    expect(matchRemote('git@gitlab.com:acme/backend/services/api.git')?.repoPath).toBe(
      'acme/backend/services/api',
    );
    expect(matchRemote('https://gitlab.com/acme/backend/services/api')?.repoPath).toBe(
      'acme/backend/services/api',
    );
  });
});

describe('matchRemote - normalisation', () => {
  it('works with or without the .git suffix', () => {
    expect(matchRemote('git@github.com:acme/production-pipeline')?.repoPath).toBe(
      'acme/production-pipeline',
    );
    expect(matchRemote('git@github.com:acme/production-pipeline.git')?.repoPath).toBe(
      'acme/production-pipeline',
    );
  });

  it('tolerates a trailing slash', () => {
    expect(matchRemote('https://github.com/acme/production-pipeline/')?.repoPath).toBe(
      'acme/production-pipeline',
    );
  });

  it('keeps a repo name that merely contains "git"', () => {
    expect(matchRemote('git@github.com:double0-dev/gitignore.git')?.repoPath).toBe(
      'double0-dev/gitignore',
    );
    expect(matchRemote('git@github.com:double0-dev/legit')?.repoPath).toBe('double0-dev/legit');
  });
});

describe('matchRemote - non-matches', () => {
  it('returns null for a self-hosted host', () => {
    // Only the two hosted providers are supported; a self-hosted GitLab must
    // not be claimed as gitlab.com.
    expect(matchRemote('git@gitlab.acme.internal:acme/api.git')).toBeNull();
    expect(matchRemote('https://gitlab.acme.internal/acme/api.git')).toBeNull();
  });

  it('returns null for other forges', () => {
    expect(matchRemote('git@bitbucket.org:acme/api.git')).toBeNull();
    expect(matchRemote('https://codeberg.org/acme/api.git')).toBeNull();
  });

  it('returns null for a local path or file remote', () => {
    expect(matchRemote('/Users/emmaw/code/production-pipeline')).toBeNull();
    expect(matchRemote('file:///Users/emmaw/code/production-pipeline')).toBeNull();
    expect(matchRemote('')).toBeNull();
  });

  it('is not fooled by a host that merely ends with a provider domain', () => {
    expect(matchRemote('https://notgithub.com/acme/api.git')).toBeNull();
    expect(matchRemote('git@evil-github.com:acme/api.git')).toBeNull();
  });

  it('returns null when there is no repo path at all', () => {
    expect(matchRemote('https://github.com/')).toBeNull();
    expect(matchRemote('git@github.com:')).toBeNull();
  });
});

describe('SUPPORTED_CAPABILITIES', () => {
  it('matches the renderer copy that gates the Pipelines tab', () => {
    // integrations-state.ts mirrors this table; a drift would show the tab for
    // a provider main cannot serve.
    expect(SUPPORTED_CAPABILITIES).toEqual({
      github: { git: true, pipelines: true },
      gitlab: { git: true, pipelines: true },
    });
  });
});

// --- the connected-account lifecycle ------------------------------------------

/**
 * These drive the real IPC handlers against a temp userData dir, with the
 * keychain (`safeStorage`) and the provider HTTP API faked. What matters here is
 * that a token is encrypted at rest, that a rejected token never gets stored,
 * and that disconnecting really clears it.
 */

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trustedEvent = { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };

const invoke = async <T = Record<string, unknown>>(
  channel: string,
  payload: unknown = {},
  event: unknown = trustedEvent,
): Promise<T> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return (await handler(event, payload)) as T;
};

type State = {
  connected: boolean;
  login: string | null;
  name: string | null;
  tokenUnreadable: boolean;
  capabilities: { git: boolean; pipelines: boolean } | null;
};

const stateOf = async (provider = 'gitlab'): Promise<State> =>
  (await invoke<{ state: State }>('integrations:get', { provider })).state;

const storeFileFor = (provider: string): string =>
  join(USER_DATA, provider === 'gitlab' ? 'gitlab-integration.json' : 'github-integration.json');

/** GitLab's OAuth-style 401 bodies (lib/api/api_guard.rb). */
const EXPIRED_BODY = {
  error: 'invalid_token',
  error_description: 'Token is expired. You can either do re-authorization or token refresh.',
};
const REVOKED_BODY = {
  error: 'invalid_token',
  error_description: 'Token was revoked. You have to re-authorize from the user.',
};

let disposeIntegrations: () => void;

beforeAll(async () => {
  disposeIntegrations = registerIntegrationsIpc();
  await whenIntegrationsLoaded();
});

afterAll(() => {
  disposeIntegrations();
  rmSync(USER_DATA, { recursive: true, force: true });
});

beforeEach(async () => {
  encryptionAvailable.value = true;
  apiResponses.length = 0;
  tokenInfo.value = tokenInfoOk();
  dbFixture.projects = [];
  // Start every case disconnected, with nothing on disk.
  for (const provider of ['gitlab', 'github']) {
    rmSync(storeFileFor(provider), { force: true });
    await invoke('integrations:disconnect', { provider });
  }
});

describe('integrations:get', () => {
  it('reports a disconnected provider', async () => {
    expect(await stateOf()).toMatchObject({ connected: false, login: null });
  });

  it('rejects an unknown provider', async () => {
    expect(await invoke('integrations:get', { provider: 'bitbucket' })).toMatchObject({
      error: 'Unknown provider',
    });
  });

  it('refuses an untrusted sender', async () => {
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    expect(await invoke('integrations:get', { provider: 'gitlab' }, untrusted)).toMatchObject({
      error: 'Untrusted sender',
    });
  });

  it('returns both providers at once', async () => {
    const { states } = await invoke<{ states: Record<string, State> }>('integrations:getAll');
    expect(Object.keys(states).sort()).toEqual(['github', 'gitlab']);
  });
});

describe('connecting', () => {
  it('stores the account after the provider accepts the token', async () => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    const res = await invoke<{ state?: State; error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-good',
    });
    expect(res.error).toBeUndefined();
    expect(res.state).toMatchObject({ connected: true, login: 'emmaw', name: 'Emma Wilson' });
  });

  it('never writes the token in the clear', async () => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-secret-value' });

    const onDisk = readFileSync(storeFileFor('gitlab'), 'utf8');
    expect(onDisk).not.toContain('glpat-secret-value');
    // …but it round-trips back through the keychain for git to use.
    expect(getIntegrationAuth('gitlab')).toMatchObject({ token: 'glpat-secret-value' });
  });

  it('refuses a token the provider rejects, storing nothing', async () => {
    apiResponses.push({ status: 401, json: { message: 'unauthorized' } });
    const res = await invoke<{ error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-bad',
    });
    expect(res.error).toContain('rejected');
    expect(existsSync(storeFileFor('gitlab'))).toBe(false);
    expect(getIntegrationAuth('gitlab')).toBeNull();
  });

  it('names an expired token', async () => {
    apiResponses.push({ status: 401, json: EXPIRED_BODY });
    const res = await invoke<{ error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-old',
    });
    expect(res.error).toBe('GitLab rejected the token - it has expired.');
    expect(getIntegrationAuth('gitlab')).toBeNull();
  });

  it('refuses a GitLab token without the api scope, storing nothing', async () => {
    // `/user` takes any scope, so a read_user token "connects" and then 401s
    // on everything the card promises (keys, pipelines).
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    tokenInfo.value = { status: 200, json: { scopes: ['read_user', 'read_repository'] } };
    const res = await invoke<{ error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-narrow',
    });
    expect(res.error).toBe(
      'GitLab accepted the token, but it lacks the api scope (it has: read_user, read_repository). Create one with the api scope.',
    );
    expect(existsSync(storeFileFor('gitlab'))).toBe(false);
    expect(getIntegrationAuth('gitlab')).toBeNull();
  });

  it('connects when the token cannot describe itself', async () => {
    // Not a personal token (OAuth, CI job): GitLab says 400 - nothing to check.
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    tokenInfo.value = { status: 400, json: { message: 'not a personal access token' } };
    const res = await invoke<{ state?: State; error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'oauth-x',
    });
    expect(res.error).toBeUndefined();
    expect(res.state?.connected).toBe(true);
  });

  it('reports an unreachable provider without storing', async () => {
    apiResponses.push({ status: 500, json: { message: 'boom' } });
    const res = await invoke<{ error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-x',
    });
    expect(res.error).toBeTruthy();
    expect(getIntegrationAuth('gitlab')).toBeNull();
  });

  it('requires a token', async () => {
    const res = await invoke<{ error?: string }>('integrations:connect', { provider: 'gitlab' });
    expect(res.error).toContain('Enter a token');
  });

  it('refuses to connect when the keychain is unavailable', async () => {
    // Storing a token we cannot encrypt would leave it in plaintext on disk.
    encryptionAvailable.value = false;
    const res = await invoke<{ error?: string }>('integrations:connect', {
      provider: 'gitlab',
      token: 'glpat-x',
    });
    expect(res.error).toContain('Secure storage');
    expect(existsSync(storeFileFor('gitlab'))).toBe(false);
  });

  it('keeps the two providers independent', async () => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-a' });

    expect((await stateOf('gitlab')).connected).toBe(true);
    expect((await stateOf('github')).connected).toBe(false);
  });
});

describe('disconnecting', () => {
  const connect = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
  };

  it('clears the account and the stored token', async () => {
    await connect();
    await invoke('integrations:disconnect', { provider: 'gitlab' });

    expect(await stateOf()).toMatchObject({ connected: false, login: null });
    expect(existsSync(storeFileFor('gitlab'))).toBe(false);
    expect(getIntegrationAuth('gitlab')).toBeNull();
  });

  it('is a no-op when nothing is connected', async () => {
    const res = await invoke<{ state: State }>('integrations:disconnect', { provider: 'gitlab' });
    expect(res.state).toMatchObject({ connected: false });
  });
});

describe('a token the keychain can no longer read', () => {
  it('reports the account as unreadable rather than silently disconnected', async () => {
    // Seen in the wild after an Electron reinstall regenerated the Safe Storage
    // entry: the blob is there but no longer decryptable. The settings card has
    // to explain that instead of offering a fresh connect as if nothing existed.
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });

    decryptThrows.value = true;
    await reloadStores();

    const state = await stateOf();
    expect(state.tokenUnreadable).toBe(true);
    expect(state.connected).toBe(false);
    expect(getIntegrationAuth('gitlab')).toBeNull();
    decryptThrows.value = false;
  });

  it('reports it the same way when the keychain is gone entirely', async () => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });

    encryptionAvailable.value = false;
    await reloadStores();

    expect((await stateOf()).tokenUnreadable).toBe(true);
  });

  it('treats a corrupt store file as no integration at all', async () => {
    writeFileSync(storeFileFor('gitlab'), '{not json');
    await reloadStores();
    expect(await stateOf()).toMatchObject({ connected: false, tokenUnreadable: false });
  });
});

describe('getIntegrationsGitEnv', () => {
  const connect = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
  };

  it('is empty with nothing connected', () => {
    expect(getIntegrationsGitEnv()).toEqual({});
  });

  it('injects the credentials git needs once connected', async () => {
    await connect();
    const env = getIntegrationsGitEnv();
    expect(env.DOUBLE0_GL_USER).toBe('emmaw');
    expect(env.DOUBLE0_GL_TOKEN).toBe('glpat-good');
    // The askpass helper is what actually feeds them to git.
    expect(env.GIT_ASKPASS).toBeTruthy();
  });

  it('does not leak the other provider’s variables', async () => {
    await connect();
    const env = getIntegrationsGitEnv();
    expect(env.DOUBLE0_GH_TOKEN).toBeUndefined();
  });

  it('writes the helper scripts again once the temp folder lost them', async () => {
    // macOS sweeps temp files it has not seen used for days: an app left open
    // that long pushed into "cannot exec …/double0-git/ssh-hosting.sh".
    await connect();
    const askpass = getIntegrationsGitEnv().GIT_ASKPASS!;
    expect(existsSync(askpass)).toBe(true);
    rmSync(askpass);
    expect(getIntegrationsGitEnv().GIT_ASKPASS).toBe(askpass);
    expect(readFileSync(askpass, 'utf8')).toBe(GIT_AUTH_SCRIPTS.askpass);
  });
});

describe('commit avatars', () => {
  type Avatars = { bySha: Record<string, string>; byEmail: Record<string, string> };
  type Lookup = { avatars: Avatars; ok?: boolean };

  const repos: string[] = [];

  /** A throwaway repo whose origin points at GitHub - that is all the lookup reads. */
  const repoWithOrigin = (url = 'git@github.com:acme/production-pipeline.git'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'double0-avatars-'));
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url]);
    repos.push(dir);
    return dir;
  };

  /** One page of GitHub's commits API, with an account matched to the author. */
  const commitsPage = [
    {
      sha: 'a1b2c3',
      author: { avatar_url: 'https://avatars.example/emmaw' },
      commit: { author: { email: 'Emma.Wilson@acme.test' } },
    },
  ];

  const connectGithub = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { login: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
  };

  afterAll(() => {
    for (const dir of repos) rmSync(dir, { recursive: true, force: true });
  });

  it('resolves the provider avatars for a repo it hosts', async () => {
    await connectGithub();
    apiResponses.push({ status: 200, json: commitsPage });
    const res = await invoke<Lookup>('integrations:commitAvatars', { cwd: repoWithOrigin() });
    expect(res.avatars.bySha['a1b2c3']).toBe('https://avatars.example/emmaw?s=44');
    // Keyed by lowercased email too, so unpushed commits by the same author match.
    expect(res.avatars.byEmail['emma.wilson@acme.test']).toBe('https://avatars.example/emmaw?s=44');
    expect(res.ok).not.toBe(false);
  });

  it('does not remember a failed lookup - the next ask retries', async () => {
    // The bug this guards: one refused/offline reply used to be cached like a
    // real answer, so every avatar in the graph stayed missing for the full
    // 10-minute TTL.
    await connectGithub();
    const cwd = repoWithOrigin();
    apiResponses.push({ status: 403, json: { message: 'rate limit exceeded' } });
    const failed = await invoke<Lookup>('integrations:commitAvatars', { cwd });
    expect(failed.ok).toBe(false);
    expect(failed.avatars.bySha).toEqual({});

    apiResponses.push({ status: 200, json: commitsPage });
    const retried = await invoke<Lookup>('integrations:commitAvatars', { cwd });
    expect(retried.ok).not.toBe(false);
    expect(retried.avatars.bySha['a1b2c3']).toBe('https://avatars.example/emmaw?s=44');
  });

  it('serves a resolved lookup from the cache', async () => {
    await connectGithub();
    const cwd = repoWithOrigin();
    apiResponses.push({ status: 200, json: commitsPage });
    await invoke<Lookup>('integrations:commitAvatars', { cwd });

    // Nothing queued: a second fetch would answer `{}` (no avatars at all), so
    // the same maps coming back prove the cache served them.
    const again = await invoke<Lookup>('integrations:commitAvatars', { cwd });
    expect(again.avatars.bySha['a1b2c3']).toBe('https://avatars.example/emmaw?s=44');
  });

  it('drops the cache when an account is connected', async () => {
    const cwd = repoWithOrigin();
    // Disconnected: resolved, but empty - and cached as such.
    const before = await invoke<Lookup>('integrations:commitAvatars', { cwd });
    expect(before.avatars.byEmail).toEqual({});

    await connectGithub();
    apiResponses.push({ status: 200, json: commitsPage });
    const after = await invoke<Lookup>('integrations:commitAvatars', { cwd });
    expect(after.avatars.bySha['a1b2c3']).toBe('https://avatars.example/emmaw?s=44');
  });

  it('reports empty maps for a repo the providers do not host', async () => {
    await connectGithub();
    const res = await invoke<Lookup>('integrations:commitAvatars', {
      cwd: repoWithOrigin('git@bitbucket.org:acme/production-pipeline.git'),
    });
    expect(res.avatars).toEqual({ bySha: {}, byEmail: {} });
    expect(res.ok).not.toBe(false);
  });
});

describe('commit identity - resolving it at connect', () => {
  type IdState = State & { identity: { name: string; email: string } | null };
  const idStateOf = async (provider: string): Promise<IdState> =>
    (await invoke<{ state: IdState }>('integrations:get', { provider })).state;

  it('takes GitLab’s dedicated commit email over the primary', async () => {
    apiResponses.push({
      status: 200,
      json: {
        username: 'emmaw',
        name: 'Emma Wilson',
        email: 'emma.wilson@acme.test',
        commit_email: 'emma.commits@acme.test',
      },
    });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
    expect((await idStateOf('gitlab')).identity).toEqual({
      name: 'Emma Wilson',
      email: 'emma.commits@acme.test',
    });
  });

  it('takes GitHub’s public profile email directly', async () => {
    apiResponses.push({
      status: 200,
      json: { login: 'jcarter', name: 'James Carter', email: 'james.carter@acme.test' },
    });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
    expect((await idStateOf('github')).identity).toEqual({
      name: 'James Carter',
      email: 'james.carter@acme.test',
    });
  });

  it('falls back to /user/emails when GitHub hides the email', async () => {
    apiResponses.push({ status: 200, json: { login: 'jcarter', name: 'James Carter' } });
    apiResponses.push({
      status: 200,
      json: [
        { email: 'secondary@acme.test', primary: false },
        { email: 'james.carter@acme.test', primary: true },
      ],
    });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
    expect((await idStateOf('github')).identity?.email).toBe('james.carter@acme.test');
  });

  it('stores no identity when the provider will not say', async () => {
    apiResponses.push({ status: 200, json: { login: 'jcarter', name: 'James Carter' } });
    apiResponses.push({ status: 404, json: { message: 'missing user:email scope' } });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
    expect((await idStateOf('github')).identity).toBeNull();
  });
});

describe('integrations:setIdentity', () => {
  const connectGitlab = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
  };

  it('saves a typed identity and survives a restart', async () => {
    await connectGitlab();
    const res = await invoke<{ state?: { identity: unknown }; error?: string }>(
      'integrations:setIdentity',
      { provider: 'gitlab', email: '  emma.wilson@acme.test  ' },
    );
    expect(res.error).toBeUndefined();
    expect(res.state?.identity).toEqual({ name: 'Emma Wilson', email: 'emma.wilson@acme.test' });

    await reloadStores();
    const after = await invoke<{ state: { identity: unknown } }>('integrations:get', {
      provider: 'gitlab',
    });
    expect(after.state.identity).toEqual({
      name: 'Emma Wilson',
      email: 'emma.wilson@acme.test',
    });
  });

  it('refuses a broken email', async () => {
    await connectGitlab();
    for (const email of ['', 'not-an-email', 'two words@acme.test']) {
      expect(
        await invoke<{ error?: string }>('integrations:setIdentity', {
          provider: 'gitlab',
          email,
        }),
      ).toMatchObject({ error: 'Enter a valid email address.' });
    }
  });

  it('refuses an untrusted sender and a disconnected provider', async () => {
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    expect(
      await invoke('integrations:setIdentity', { provider: 'gitlab', email: 'a@b.c' }, untrusted),
    ).toMatchObject({ error: 'Untrusted sender' });
    expect(
      await invoke<{ error?: string }>('integrations:setIdentity', {
        provider: 'gitlab',
        email: 'a@b.c',
      }),
    ).toMatchObject({ error: 'Connect a GitLab account first.' });
  });
});

describe('integrations:applySettings', () => {
  // The settings import path: the exportable choices (fallback ticks,
  // per-project ticks, commit identity) arrive as one patch - connected or not.
  type Prefs = {
    capabilities: { git: boolean; pipelines: boolean };
    projects: Record<string, Partial<{ git: boolean; pipelines: boolean }>>;
    identity: { name: string; email: string } | null;
  };
  const DEFAULTS: Prefs = {
    capabilities: { git: true, pipelines: true },
    projects: {},
    identity: null,
  };
  const PREFS: Prefs = {
    capabilities: { git: true, pipelines: false },
    projects: { 'p-prod': { pipelines: true }, 'p-web': { git: false } },
    identity: { name: 'Emma Wilson', email: 'emma.wilson@acme.test' },
  };

  const connectGitlab = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
  };
  const prefsOf = async (provider = 'gitlab'): Promise<Prefs> =>
    (await invoke<{ state: { preferences: Prefs } }>('integrations:get', { provider })).state
      .preferences;
  const apply = (preferences: unknown, provider = 'gitlab') =>
    invoke<{ error?: string; state?: { preferences: Prefs } }>('integrations:applySettings', {
      provider,
      preferences,
    });

  it('reports the defaults for a provider nothing is known about', async () => {
    expect(await prefsOf()).toEqual(DEFAULTS);
  });

  it('replaces a connected account’s choices, keeps the token, survives a restart', async () => {
    await connectGitlab();
    const res = await apply(PREFS);
    expect(res.error).toBeUndefined();
    expect(res.state?.preferences).toEqual(PREFS);
    await reloadStores();
    expect((await stateOf()).connected).toBe(true);
    expect(await prefsOf()).toEqual(PREFS);
  });

  it('keeps choices made while disconnected and adopts them on the next connect', async () => {
    // Import-then-connect on a fresh machine: the choices wait in the store
    // file (token-less), survive a restart, and the connect takes them over -
    // the typed identity included, ahead of whatever the provider reports.
    expect((await apply(PREFS)).error).toBeUndefined();
    expect((await stateOf()).connected).toBe(false);
    expect(await prefsOf()).toEqual(PREFS);
    await reloadStores();
    expect((await stateOf()).connected).toBe(false);
    expect(await prefsOf()).toEqual(PREFS);

    await connectGitlab();
    expect((await stateOf()).connected).toBe(true);
    expect(await prefsOf()).toEqual(PREFS);
  });

  it('a reconnect keeps the per-project ticks', async () => {
    // Regression: connect used to rebuild the store from scratch, so re-entering
    // a token silently reset every project's ticks.
    await connectGitlab();
    await invoke('integrations:setProjectCapability', {
      provider: 'gitlab',
      projectId: 'p-prod',
      capability: 'pipelines',
      enabled: false,
    });
    await connectGitlab();
    expect((await prefsOf()).projects).toEqual({ 'p-prod': { pipelines: false } });
  });

  it('a present field replaces wholesale, an absent one keeps', async () => {
    await connectGitlab();
    await apply(PREFS);
    await apply({ projects: {} });
    const after = await prefsOf();
    expect(after.projects).toEqual({});
    expect(after.identity).toEqual(PREFS.identity);
    expect(after.capabilities).toEqual(PREFS.capabilities);
  });

  it('disconnecting forgets choices that were waiting for a connect', async () => {
    await apply(PREFS);
    await invoke('integrations:disconnect', { provider: 'gitlab' });
    expect(await prefsOf()).toEqual(DEFAULTS);
    expect(existsSync(storeFileFor('gitlab'))).toBe(false);
  });

  it('refuses malformed preferences without touching the store', async () => {
    await connectGitlab();
    const before = await prefsOf();
    const cases: [unknown, string][] = [
      ['nope', 'Invalid preferences'],
      [{ capabilities: { git: 'yes' } }, 'Invalid capabilities'],
      [{ projects: [] }, 'Invalid project capabilities'],
      [{ projects: { 'p-prod': { pipelines: 1 } } }, 'Invalid capabilities for project p-prod'],
      [{ identity: { name: '', email: 'a@b.c' } }, 'Invalid commit identity'],
      [
        { identity: { name: 'Emma Wilson', email: 'not an email' } },
        'Enter a valid email address.',
      ],
    ];
    for (const [preferences, error] of cases) {
      expect(await apply(preferences), JSON.stringify(preferences)).toMatchObject({ error });
    }
    expect(await prefsOf()).toEqual(before);
  });

  it('refuses an untrusted sender and an unknown provider', async () => {
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    expect(
      await invoke(
        'integrations:applySettings',
        { provider: 'gitlab', preferences: PREFS },
        untrusted,
      ),
    ).toMatchObject({ error: 'Untrusted sender' });
    expect(await apply(PREFS, 'bitbucket')).toMatchObject({ error: 'Unknown provider' });
    expect(await prefsOf()).toEqual(DEFAULTS);
  });
});

describe('commit identity - pinning it into project repos', () => {
  const repos: string[] = [];

  const projectRepo = (url = 'git@github.com:acme/production-pipeline.git'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'double0-identity-'));
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url]);
    repos.push(dir);
    return dir;
  };

  const localConfig = (dir: string, key: string): string | null => {
    try {
      return execFileSync('git', ['-C', dir, 'config', '--local', '--get', key], {
        encoding: 'utf8',
      }).trim();
    } catch {
      return null;
    }
  };

  const connectGithubWithEmail = async (): Promise<void> => {
    apiResponses.push({
      status: 200,
      json: { login: 'jcarter', name: 'James Carter', email: 'james.carter@acme.test' },
    });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
  };

  /** Register `dir` as project p1 and re-resolve its remote. */
  const adoptProject = async (dir: string): Promise<void> => {
    dbFixture.projects = [{ id: 'p1', path: dir }];
    await refreshProjectScopes({ rereadRemotes: true });
  };

  afterAll(() => {
    for (const dir of repos) rmSync(dir, { recursive: true, force: true });
  });

  it('writes the account identity into a Git-ticked project’s local config', async () => {
    const dir = projectRepo();
    await connectGithubWithEmail();
    await adoptProject(dir);
    await syncCommitIdentities();

    // Local config beats the global one - this is the fix for an outside tool
    // (a git client's profile switch) rewriting ~/.gitconfig's user.email.
    expect(localConfig(dir, 'user.email')).toBe('james.carter@acme.test');
    expect(localConfig(dir, 'user.name')).toBe('James Carter');
    expect(localConfig(dir, 'double0.identityEmail')).toBe('james.carter@acme.test');
  });

  it('never overwrites an identity the user set themselves', async () => {
    const dir = projectRepo();
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'personal@example.test']);
    await connectGithubWithEmail();
    await adoptProject(dir);
    await syncCommitIdentities();

    expect(localConfig(dir, 'user.email')).toBe('personal@example.test');
    expect(localConfig(dir, 'double0.identityEmail')).toBeNull();
  });

  it('unpins only what it wrote when the Git tick goes off', async () => {
    const dir = projectRepo();
    await connectGithubWithEmail();
    await adoptProject(dir);
    await syncCommitIdentities();
    expect(localConfig(dir, 'user.email')).toBe('james.carter@acme.test');

    await invoke('integrations:setProjectCapability', {
      provider: 'github',
      projectId: 'p1',
      capability: 'git',
      enabled: false,
    });
    await syncCommitIdentities();

    expect(localConfig(dir, 'user.email')).toBeNull();
    expect(localConfig(dir, 'user.name')).toBeNull();
    expect(localConfig(dir, 'double0.identityEmail')).toBeNull();
  });

  it('leaves a hand-edited identity in place when unpinning', async () => {
    const dir = projectRepo();
    await connectGithubWithEmail();
    await adoptProject(dir);
    await syncCommitIdentities();
    // The user overrode what we wrote - disconnecting must not delete their choice.
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'personal@example.test']);

    await invoke('integrations:disconnect', { provider: 'github' });
    await syncCommitIdentities();

    expect(localConfig(dir, 'user.email')).toBe('personal@example.test');
    expect(localConfig(dir, 'double0.identityEmail')).toBeNull();
  });

  it('repinIdentity overwrites even a hand-set value - it is the explicit fix action', async () => {
    const dir = projectRepo();
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'personal@example.test']);
    await connectGithubWithEmail();
    await adoptProject(dir);

    const res = await invoke<{ ok?: boolean; error?: string }>('integrations:repinIdentity', {
      cwd: dir,
    });
    expect(res).toEqual({ ok: true });
    expect(localConfig(dir, 'user.email')).toBe('james.carter@acme.test');
  });

  it('repinIdentity refuses folders no connected account covers', async () => {
    const dir = projectRepo('git@bitbucket.org:acme/production-pipeline.git');
    await connectGithubWithEmail();
    await adoptProject(dir);
    expect(
      await invoke<{ error?: string }>('integrations:repinIdentity', { cwd: dir }),
    ).toMatchObject({ error: 'No connected account covers this project.' });
  });
});

// --- folder-of-repos projects ----------------------------------------------------

/**
 * A project opened on a parent folder (`acme/`) whose stacks are separate
 * checkouts (`acme/api`, `acme/web`): the folder has no remote, so every tick
 * used to read "No git remote" and Pipelines never showed. Each child repo now
 * gets its own scope, remote and ticks.
 */
describe('folder-of-repos projects', () => {
  const dirs: string[] = [];
  type Scope = {
    provider: string | null;
    remoteLabel: string | null;
    repos: {
      name: string;
      path: string;
      scopeKey: string;
      provider: string | null;
      remoteLabel: string | null;
      capabilities: { git: boolean; pipelines: boolean };
    }[];
  };

  /** `acme/` holding `api` (GitHub), `web` (Bitbucket) and a plain `notes/`. */
  const folderOfRepos = (): string => {
    const parent = mkdtempSync(join(tmpdir(), 'double0-acme-'));
    dirs.push(parent);
    for (const [name, url] of [
      ['api', 'git@github.com:acme/api.git'],
      ['web', 'git@bitbucket.org:acme/web.git'],
    ]) {
      const dir = join(parent, name);
      execFileSync('git', ['init', '-q', dir]);
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url]);
    }
    mkdirSync(join(parent, 'notes'));
    return parent;
  };

  const connectGithub = async (): Promise<void> => {
    apiResponses.push({
      status: 200,
      json: { login: 'jcarter', name: 'James Carter', email: 'james.carter@acme.test' },
    });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
  };

  const scopeOf = async (parent: string): Promise<Scope> => {
    dbFixture.projects = [{ id: 'p1', path: parent }];
    await refreshProjectScopes({ rereadRemotes: true });
    const all = await invoke<{ scopes: Scope[] }>('integrations:getAll', {});
    // `getAll` leaves a pass running behind its answer; let it land so the
    // case's own next pass starts fresh instead of joining it.
    await refreshProjectScopes();
    return all.scopes[0];
  };

  const setTick = (projectId: string, capability: string, enabled: boolean): Promise<unknown> =>
    invoke('integrations:setProjectCapability', {
      provider: 'github',
      projectId,
      capability,
      enabled,
    });

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dbFixture.projects = [];
  });

  it('lists each child repo with its own remote, the parent keeping none', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    const scope = await scopeOf(parent);
    expect(scope.provider).toBeNull();
    expect(scope.repos).toMatchObject([
      {
        name: 'api',
        path: join(parent, 'api'),
        scopeKey: 'p1/api',
        provider: 'github',
        remoteLabel: 'github.com/acme',
        capabilities: { git: true, pipelines: true },
      },
      // Not a host we support - listed, but it has nothing to tick.
      { name: 'web', provider: null, remoteLabel: null },
    ]);
  });

  it('keeps a repo’s tick apart from the project’s, down to its worktrees', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    const worktree = join(parent, 'api', '.worktree', 'fix-auth');
    expect(isCapabilityEnabledForPath('github', 'pipelines', worktree)).toBe(true);

    await setTick('p1/api', 'pipelines', false);
    expect(isCapabilityEnabledForPath('github', 'pipelines', join(parent, 'api'))).toBe(false);
    // A session worktree cut under the repo follows the repo's tick, not the
    // project's - otherwise its feed would ignore the choice.
    expect(isCapabilityEnabledForPath('github', 'pipelines', worktree)).toBe(false);
    expect((await scopeOf(parent)).repos[0].capabilities.pipelines).toBe(false);
  });

  it('lets a repo with no choice of its own inherit the project’s', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    await setTick('p1', 'git', false);
    expect(isCapabilityEnabledForPath('github', 'git', join(parent, 'api'))).toBe(false);
    await setTick('p1/api', 'git', true);
    expect(isCapabilityEnabledForPath('github', 'git', join(parent, 'api'))).toBe(true);
  });

  it('pins the commit identity into each ticked child repo', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    await syncCommitIdentities();
    const email = (dir: string): string | null => {
      try {
        return execFileSync('git', ['-C', dir, 'config', '--local', '--get', 'user.email'], {
          encoding: 'utf8',
        }).trim();
      } catch {
        return null;
      }
    };
    expect(email(join(parent, 'api'))).toBe('james.carter@acme.test');
    // Bitbucket: no connected account owns it, so nothing is written.
    expect(email(join(parent, 'web'))).toBeNull();

    await setTick('p1/api', 'git', false);
    await syncCommitIdentities();
    expect(email(join(parent, 'api'))).toBeNull();
  });

  it('re-reads remotes after a pass that was already running', async () => {
    // `getAll` leaves a plain pass running behind its answer. A re-read asked
    // for meanwhile used to be answered by that pass - which keeps every known
    // remote - so a remote changed on disk stayed stale until the next ask.
    const parent = folderOfRepos();
    await connectGithub();
    expect((await scopeOf(parent)).repos[1]).toMatchObject({ name: 'web', provider: null });
    const web = join(parent, 'web');
    execFileSync('git', ['-C', web, 'remote', 'set-url', 'origin', 'git@github.com:acme/web.git']);

    const plain = refreshProjectScopes();
    await refreshProjectScopes({ rereadRemotes: true });
    await plain;
    // `getAll` answers from the cache before its own pass - what the re-read left.
    const all = await invoke<{ scopes: Scope[] }>('integrations:getAll', {});
    expect(all.scopes[0].repos[1]).toMatchObject({ name: 'web', provider: 'github' });
  });

  it('picks up a stack cloned after launch on the next ordinary pass', async () => {
    // Only Settings re-read remotes, so a new clone got no scope of its own -
    // its session fell back to the project's ticks and was never pinned -
    // until Settings next opened.
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    await setTick('p1', 'pipelines', false);
    const mobile = join(parent, 'mobile');
    execFileSync('git', ['init', '-q', mobile]);
    execFileSync('git', [
      '-C',
      mobile,
      'remote',
      'add',
      'origin',
      'git@github.com:acme/mobile.git',
    ]);
    await setTick('p1/mobile', 'pipelines', true);
    expect(isCapabilityEnabledForPath('github', 'pipelines', mobile)).toBe(false);

    await refreshProjectScopes(); // what a session row change triggers
    expect(isCapabilityEnabledForPath('github', 'pipelines', mobile)).toBe(true);
  });

  it('forgets a project’s repos once the project is gone', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    await setTick('p1/api', 'git', false);
    expect(isCapabilityEnabledForPath('github', 'git', join(parent, 'api'))).toBe(false);
    dbFixture.projects = [];
    await refreshProjectScopes();
    // Outside every project: the account fallback (on), not the stale repo tick.
    expect(isCapabilityEnabledForPath('github', 'git', join(parent, 'api'))).toBe(true);
  });

  it('hands git its token in a child repo only while that repo’s Git tick is on', async () => {
    const parent = folderOfRepos();
    await connectGithub();
    await scopeOf(parent);
    const api = join(parent, 'api', '.worktree', 'fix-auth');
    expect(getIntegrationsGitEnv(api).DOUBLE0_GH_TOKEN).toBe('ghp-good');
    await setTick('p1/api', 'git', false);
    expect(getIntegrationsGitEnv(api).DOUBLE0_GH_TOKEN).toBeUndefined();
  });

  it('repins the identity into the child repo the folder sits in', async () => {
    const parent = folderOfRepos();
    const api = join(parent, 'api');
    mkdirSync(join(api, 'src'));
    execFileSync('git', ['-C', api, 'config', 'user.email', 'personal@example.test']);
    await connectGithub();
    await scopeOf(parent);
    expect(await invoke('integrations:repinIdentity', { cwd: join(api, 'src') })).toEqual({
      ok: true,
    });
    expect(
      execFileSync('git', ['-C', api, 'config', '--local', '--get', 'user.email'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('james.carter@acme.test');
    // The Bitbucket stack has no connected account to pin from.
    expect(
      await invoke<{ error?: string }>('integrations:repinIdentity', { cwd: join(parent, 'web') }),
    ).toMatchObject({ error: 'No connected account covers this project.' });
  });

  it('lists no child repos for a project that is a checkout itself', async () => {
    // A repo with nested checkouts is still one project on one remote.
    const dir = mkdtempSync(join(tmpdir(), 'double0-mono-'));
    dirs.push(dir);
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['init', '-q', join(dir, 'vendor')]);
    expect((await scopeOf(dir)).repos).toEqual([]);
  });
});

// --- explaining a rejection after the fact -------------------------------------

/**
 * GraphQL answers a bare 401 to an expired, a revoked and an under-scoped token
 * alike, so the pipelines banner asks here - and the answer has to come from
 * the token itself, not from what was true at connect time.
 */
describe('describeTokenRejection', () => {
  const connectGitlab = async (): Promise<void> => {
    apiResponses.push({ status: 200, json: { username: 'emmaw', name: 'Emma Wilson' } });
    await invoke('integrations:connect', { provider: 'gitlab', token: 'glpat-good' });
    expect(getIntegrationAuth('gitlab')).not.toBeNull();
  };

  it('says the token expired', async () => {
    await connectGitlab();
    tokenInfo.value = { status: 401, json: EXPIRED_BODY };
    expect(await describeTokenRejection('gitlab')).toBe(
      'The GitLab token has expired - create a new one and reconnect in Settings → Integrations.',
    );
  });

  it('says the token was revoked', async () => {
    await connectGitlab();
    tokenInfo.value = { status: 401, json: REVOKED_BODY };
    expect(await describeTokenRejection('gitlab')).toBe(
      'The GitLab token was revoked - create a new one and reconnect in Settings → Integrations.',
    );
  });

  it('blames a missing api scope when the token is otherwise alive', async () => {
    await connectGitlab();
    tokenInfo.value = { status: 200, json: { scopes: ['read_user', 'write_repository'] } };
    expect(await describeTokenRejection('gitlab')).toBe(
      'The GitLab token lacks the api scope (it has: read_user, write_repository) - create one with the api scope and reconnect in Settings → Integrations.',
    );
  });

  it('treats read_api as enough to read, so a rejection stays unexplained', async () => {
    await connectGitlab();
    tokenInfo.value = { status: 200, json: { scopes: ['read_api'] } };
    expect(await describeTokenRejection('gitlab')).toBe(
      'GitLab rejected the token - reconnect in Settings → Integrations.',
    );
  });

  it('falls back to a plain rejection when disconnected or unsure', async () => {
    expect(await describeTokenRejection('gitlab')).toBe(
      'GitLab rejected the token - reconnect in Settings → Integrations.',
    );
    await connectGitlab();
    tokenInfo.value = { status: 500, json: null };
    expect(await describeTokenRejection('gitlab')).toBe(
      'GitLab rejected the token - reconnect in Settings → Integrations.',
    );
  });

  it('has nothing to ask GitHub, so answers plainly', async () => {
    apiResponses.push({ status: 200, json: { login: 'jcarter', name: 'James Carter' } });
    await invoke('integrations:connect', { provider: 'github', token: 'ghp-good' });
    expect(await describeTokenRejection('github')).toBe(
      'GitHub rejected the token - reconnect in Settings → Integrations.',
    );
  });
});
