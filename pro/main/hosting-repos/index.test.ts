import { execFileSync } from 'node:child_process';
import { PROVIDER_HOST_KEYS } from '../hosts/provider-host-keys';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import { localRuntime, type ExecOptions, type HostRuntime } from '@main/host-runtime';

/**
 * The clone IPC: the repo list (pages, grouping, the token, a next link to
 * another origin never followed), where a clone would land, and real clones -
 * the URL main builds is mapped onto a local bare repo with git's own
 * `url.<base>.insteadOf`, so the whole `git clone` runs. Integrations are
 * stubbed (their token store needs safeStorage).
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
  auth: { token: 'tok-123', login: 'emmaw' } as { token: string; login: string } | null,
  rereads: 0,
}));
vi.mock('../integrations/integrations', () => ({
  getIntegrationAuth: () => integrations.auth,
  getIntegrationsGitEnv: () => ({}),
  cloneProtocolFor: () => 'https',
  providerEndpoints: (id: string) =>
    id === 'github'
      ? { host: 'github.test', apiBase: 'https://api.github.test' }
      : { host: 'gitlab.test', apiBase: 'https://gitlab.test/api/v4' },
  describeTokenRejection: async () => 'The GitHub token has expired - reconnect.',
  whenIntegrationsLoaded: () => Promise.resolve(),
  rereadProjectScopes: async () => {
    integrations.rereads++;
  },
  matchRemote: (url: string) => {
    const m =
      /^git@github\.test:(.+?)(?:\.git)?$/.exec(url) ??
      /^https:\/\/github\.test\/(.+?)(?:\.git)?$/.exec(url);
    return m ? { provider: 'github', repoPath: m[1], webBase: 'https://github.test' } : null;
  },
}));

const { registerHostingReposIpc, resetHostingReposState } = await import('./index');

// What main pushed to the window that asked (clone progress).
const pushed: { channel: string; payload: Record<string, unknown> }[] = [];
const trusted = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return {
    senderFrame: mainFrame,
    sender: {
      mainFrame,
      id: 1,
      isDestroyed: () => false,
      send: (channel: string, payload: Record<string, unknown>) =>
        pushed.push({ channel, payload }),
    },
  };
})();
const foreign = (() => {
  const mainFrame = { url: 'https://evil.example/' };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 2 } };
})();

const call = <T>(channel: string, payload: unknown, event: unknown = trusted): Promise<T> =>
  Promise.resolve(handlers.get(channel)!(event, payload)) as Promise<T>;

let scratch: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' });

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'double0-clone-'));
  // A bare "remote" with one commit, served for https://github.test/acme/…
  const seed = join(scratch, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), '# production-pipeline\n');
  git(seed, 'add', '.');
  git(
    seed,
    '-c',
    'user.name=Emma Wilson',
    '-c',
    'user.email=emmaw@example.com',
    'commit',
    '-qm',
    'init',
  );
  mkdirSync(join(scratch, 'remote', 'acme'), { recursive: true });
  git(
    scratch,
    'clone',
    '-q',
    '--bare',
    seed,
    join(scratch, 'remote', 'acme', 'production-pipeline.git'),
  );
  // git reads these from the env the clone inherits.
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${join(scratch, 'remote')}/.insteadOf`);
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'https://github.test/');
  registerHostingReposIpc();
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
  resetHostingReposState();
  integrations.auth = { token: 'tok-123', login: 'emmaw' };
  integrations.rereads = 0;
  vi.unstubAllGlobals();
});

type ListAnswer = {
  login?: string;
  groups?: { owner: string; personal: boolean; repos: { repoPath: string }[] }[];
  truncated?: boolean;
  error?: string;
};

describe('repos:list', () => {
  const page = (body: unknown, link?: string): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: link ? { link, 'content-type': 'application/json' } : {},
    });

  it('reads every page with the stored token and groups by owner, own account first', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('page=2')
        ? page([{ name: 'notes', full_name: 'emmaw/notes', owner: { login: 'emmaw' } }])
        : page(
            [{ name: 'web', full_name: 'acme/web', owner: { login: 'acme' } }],
            '<https://api.github.test/user/repos?page=2>; rel="next"',
          ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const answer = await call<ListAnswer>('repos:list', { provider: 'github' });
    expect(answer.error).toBeUndefined();
    expect(answer.groups?.map((g) => [g.owner, g.personal])).toEqual([
      ['emmaw', true],
      ['acme', false],
    ]);
    expect(answer.truncated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const init = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init[1].headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
  });

  it('never follows a next link to another origin - the token rides on it', async () => {
    const fetchMock = vi.fn(async () =>
      page(
        [{ name: 'web', full_name: 'acme/web', owner: { login: 'acme' } }],
        '<https://evil.example/steal>; rel="next"',
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await call<ListAnswer>('repos:list', { provider: 'github' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers from the cache until asked fresh, and never caches an error', async () => {
    const fetchMock = vi.fn(async () => page([]));
    vi.stubGlobal('fetch', fetchMock);
    await call('repos:list', { provider: 'gitlab' });
    await call('repos:list', { provider: 'gitlab' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await call('repos:list', { provider: 'gitlab', fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const failing = vi.fn(async () => new Response('', { status: 500 }));
    vi.stubGlobal('fetch', failing);
    expect((await call<ListAnswer>('repos:list', { provider: 'github' })).error).toMatch(/500/);
    await call('repos:list', { provider: 'github' });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('explains a rejected token, and says when the account is not connected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 401 })),
    );
    expect((await call<ListAnswer>('repos:list', { provider: 'github' })).error).toMatch(/expired/);
    integrations.auth = null;
    expect((await call<ListAnswer>('repos:list', { provider: 'github', fresh: true })).error).toBe(
      'GitHub is not connected.',
    );
  });

  it('refuses an untrusted sender and an unknown provider', async () => {
    expect(await call('repos:list', { provider: 'github' }, foreign)).toEqual({
      error: 'Untrusted sender',
    });
    expect(await call('repos:list', { provider: 'bitbucket' })).toEqual({
      error: 'Unknown provider',
    });
  });
});

type TargetAnswer = { target?: string; state?: string; parentState?: string; code?: string };

describe('repos:target', () => {
  it('names the folder a clone lands in and what is there', async () => {
    const parent = join(scratch, 'target-check');
    expect(
      await call<TargetAnswer>('repos:target', { parent, name: 'web', intoFolder: false }),
    ).toEqual({ target: join(parent, 'web'), state: 'missing', parentState: 'missing' });
    mkdirSync(parent);
    writeFileSync(join(parent, '.DS_Store'), '');
    // git's rule: a hidden file is still "not empty".
    expect(
      await call<TargetAnswer>('repos:target', { parent, name: null, intoFolder: true }),
    ).toMatchObject({ target: parent, state: 'not-empty' });
  });

  it('refuses a relative parent and a name that is a path', async () => {
    expect(
      (await call<TargetAnswer>('repos:target', { parent: 'rel', name: 'x', intoFolder: false }))
        .code,
    ).toBe('EINVAL');
    expect(
      (
        await call<TargetAnswer>('repos:target', {
          parent: scratch,
          name: '@main/escape',
          intoFolder: false,
        })
      ).code,
    ).toBe('EINVAL');
  });
});

type CloneAnswer = { path?: string; error?: string; code?: string };

const cloneReq = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'c1',
  provider: 'github',
  repoPath: 'acme/production-pipeline',
  parent: join(scratch, 'work'),
  name: 'production-pipeline',
  intoFolder: false,
  ...over,
});

describe('repos:clone', () => {
  it('clones into a new subfolder, creating the missing parents, and re-reads the scopes', async () => {
    const parent = join(scratch, 'deep', 'new', 'folder');
    const answer = await call<CloneAnswer>('repos:clone', cloneReq({ parent }));
    expect(answer).toEqual({ path: join(parent, 'production-pipeline') });
    expect(existsSync(join(parent, 'production-pipeline', 'README.md'))).toBe(true);
    expect(
      git(join(parent, 'production-pipeline'), 'config', '--get', 'remote.origin.url').trim(),
    ).toBe('https://github.test/acme/production-pipeline.git');
    expect(integrations.rereads).toBe(1);
  });

  it('reports progress to the window that asked, only ever forward', async () => {
    pushed.length = 0;
    const parent = join(scratch, 'progress');
    await call<CloneAnswer>('repos:clone', cloneReq({ id: 'p1', parent }));
    const reports = pushed.filter((p) => p.channel === 'repos:cloneProgress');
    expect(reports.length).toBeGreaterThan(0);
    expect(reports.every((r) => r.payload.id === 'p1')).toBe(true);
    // The bar only moves forward, and a phase change always reaches the window.
    const overall = reports.map((r) => r.payload.overall as number);
    expect(overall).toEqual([...overall].sort((a, b) => a - b));
    expect(reports.at(-1)?.payload.phase).toMatch(/receiving|resolving|checkout/);
  });

  it('clones straight into an empty folder', async () => {
    const folder = join(scratch, 'empty-project');
    mkdirSync(folder);
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'c2', parent: folder, name: null, intoFolder: true }),
    );
    expect(answer).toEqual({ path: folder });
    expect(existsSync(join(folder, '.git'))).toBe(true);
  });

  it('refuses a destination that is not empty, before running git', async () => {
    const folder = join(scratch, 'busy-project');
    mkdirSync(folder);
    writeFileSync(join(folder, 'notes.txt'), 'keep me');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'c3', parent: folder, name: null, intoFolder: true }),
    );
    expect(answer.code).toBe('EEXIST');
    expect(readdirSync(folder)).toEqual(['notes.txt']);
    expect(integrations.rereads).toBe(0);
  });

  it('removes the folders it created when the clone fails', async () => {
    const parent = join(scratch, 'failed', 'nested');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'c4', parent, repoPath: 'acme/missing-repo', name: 'missing-repo' }),
    );
    expect(answer.code).toBe('EGIT');
    expect(answer.error).toMatch(/not found|does not appear/i);
    // `failed/` and `failed/nested/` were made for this clone only.
    expect(existsSync(join(scratch, 'failed'))).toBe(false);
  });

  it('refuses option-shaped and escaping requests and untrusted senders', async () => {
    for (const bad of [
      cloneReq({ repoPath: '--upload-pack=touch /tmp/x' }),
      cloneReq({ repoPath: 'acme/../../etc' }),
      cloneReq({ name: '@main/outside' }),
      cloneReq({ name: '-c' }),
      cloneReq({ parent: 'relative/folder' }),
      cloneReq({ provider: 'file' }),
      cloneReq({ id: '' }),
    ]) {
      expect((await call<CloneAnswer>('repos:clone', bad)).code, JSON.stringify(bad)).toBe(
        'EINVAL',
      );
    }
    expect((await call<CloneAnswer>('repos:clone', cloneReq(), foreign)).code).toBe('EACCES');
  });

  it('says when the account is not connected', async () => {
    integrations.auth = null;
    expect((await call<CloneAnswer>('repos:clone', cloneReq({ id: 'c5' }))).code).toBe('ENOTCONN');
  });
});

describe('a clone onto a host', () => {
  // A host this machine runs on clones ON the host
  // through its runtime (exec / fs there) - never this machine's git or fs at
  // the host's path; a host it cannot run on (unknown, flag off) keeps the
  // refusal.
  type Run = { file: string; args: string[]; opts: ExecOptions };
  const runs: Run[] = [];
  let mode: 'real' | 'auth' | 'hostkey' | 'down' | 'hang' = 'real';
  /** The host's `ssh-add -l` (never this machine's agent): 2 = no agent there. */
  let agentList = {
    code: 2,
    stdout: '',
    stderr: 'Could not open a connection to your authentication agent.',
  };
  let hostHome: string;

  /** The host's runtime: recorded, and run on this machine in a scratch "host" folder. */
  const hostRuntime = (): HostRuntime => ({
    ...localRuntime,
    remote: { hostId: 'build-box', label: () => 'build-box' },
    exec: async (file, args, opts = {}) => {
      runs.push({ file, args, opts });
      if (file === 'ssh-add') return agentList;
      if (file === 'git' && mode === 'auth') {
        opts.onStderr?.("Cloning into 'x'...\ngit@github.test: Permission denied (publickey).\n");
        return { code: 128, stdout: '', stderr: 'Permission denied (publickey).' };
      }
      if (file === 'git' && mode === 'hostkey') {
        return {
          code: 128,
          stdout: '',
          stderr:
            'No ED25519 host key is known for github.test and you have requested strict checking.\nHost key verification failed.\n',
        };
      }
      if (file === 'git' && mode === 'down') {
        throw Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' });
      }
      if (file === 'git' && mode === 'hang') {
        await new Promise<void>((r) => opts.signal?.addEventListener('abort', () => r()));
        return { code: 143, stdout: '', stderr: '' };
      }
      return localRuntime.exec(file, args, opts);
    },
  });

  let restore: (() => void)[] = [];
  beforeAll(async () => {
    hostHome = join(scratch, 'build-box-home');
    mkdirSync(hostHome);
    // The host's own credentials: here, the ssh form of the URL maps onto the
    // same bare repo.
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_1', `url.file://${join(scratch, 'remote')}/.insteadOf`);
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'git@github.test:');
  });
  beforeEach(async () => {
    runs.length = 0;
    mode = 'real';
    const {
      localRuntime: local,
      setHostRuntimeLookup,
      setRuntimeResolver,
    } = await import('@main/host-runtime');
    const host = hostRuntime();
    restore = [
      setHostRuntimeLookup((id) => (id === 'build-box' ? host : null)),
      setRuntimeResolver((path) => (path?.startsWith(hostHome) ? host : local)),
    ];
  });
  afterEach(() => {
    for (const r of restore.splice(0)) r();
  });

  const gitRun = (): Run => runs.find((r) => r.file === 'git')!;

  it('clones on the host over ssh with the host credentials - no token, no askpass, no ssh wrapper', async () => {
    integrations.auth = null; // the account is not needed for a host clone
    pushed.length = 0;
    const parent = join(hostHome, 'src');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h1', parent, hostId: 'build-box' }),
    );
    expect(answer).toEqual({ path: join(parent, 'production-pipeline') });
    const run = gitRun();
    // `--` before the URL: neither the URL nor the path can become an option.
    expect(run.args).toEqual([
      '-c',
      'core.quotepath=false',
      'clone',
      '--progress',
      '--',
      'git@github.test:acme/production-pipeline.git',
      join(parent, 'production-pipeline'),
    ]);
    expect(run.opts.cwd).toBe(parent);
    // Nothing of this machine's env is handed to the host: no `env` at all
    // (the remote runtime then sends no overlay of it), only git's switches
    // and the no-prompt set, verbatim.
    expect(run.opts.env).toBeUndefined();
    expect(run.opts.overlayEnv).toEqual({
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: '0',
      DISPLAY: '',
    });
    const frame = JSON.stringify(run);
    expect(frame).not.toContain('tok-123');
    expect(frame).not.toMatch(/DOUBLE0_|GIT_SSH_COMMAND|double0-git/);
    expect(existsSync(join(parent, 'production-pipeline', 'README.md'))).toBe(true);
    expect(pushed.some((p) => p.channel === 'repos:cloneProgress' && p.payload.id === 'h1')).toBe(
      true,
    );
    expect(integrations.rereads).toBe(1);
  });

  it('takes https when asked, and a parent under a remote project without naming the host', async () => {
    const parent = join(hostHome, 'project');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h2', parent, transport: 'https' }),
    );
    expect(answer).toEqual({ path: join(parent, 'production-pipeline') });
    expect(gitRun().args).toContain('https://github.test/acme/production-pipeline.git');
  });

  it('reads the target folder on the host', async () => {
    const parent = join(hostHome, 'target');
    mkdirSync(join(parent, 'taken'), { recursive: true });
    writeFileSync(join(parent, 'taken', 'f'), 'x');
    expect(
      await call<TargetAnswer>('repos:target', {
        parent,
        name: 'taken',
        intoFolder: false,
        hostId: 'build-box',
      }),
    ).toEqual({ target: join(parent, 'taken'), state: 'not-empty', parentState: 'not-empty' });
  });

  it("says the host's credentials were refused and removes the folders it made there", async () => {
    mode = 'auth';
    const parent = join(hostHome, 'refused', 'deep');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h3', parent, hostId: 'build-box' }),
    );
    expect(answer).toEqual({
      error:
        "build-box's credentials were refused - turn on Forward SSH agent for build-box, or add a key there.",
      code: 'EREMOTEAUTH',
    });
    expect(existsSync(join(hostHome, 'refused'))).toBe(false);
    expect(integrations.rereads).toBe(0);
  });

  it("names an empty forwarded agent instead of the account's access", async () => {
    // Forwarded, but not the agent holding the key (a 1Password user's
    // SSH_AUTH_SOCK is macOS's own, empty agent).
    mode = 'auth';
    agentList = { code: 1, stdout: 'The agent has no identities.\n', stderr: '' };
    try {
      const answer = await call<CloneAnswer>(
        'repos:clone',
        cloneReq({ id: 'h9', parent: join(hostHome, 'empty-agent'), hostId: 'build-box' }),
      );
      expect(answer).toMatchObject({ code: 'EAGENTEMPTY' });
      expect(answer.error).toMatch(/reached this computer's ssh agent, but it holds no keys/);
    } finally {
      agentList = { code: 2, stdout: '', stderr: 'no agent' };
    }
  });

  it('names the forwarded keys the remote refused - the usual cause is a key kept in a file', async () => {
    mode = 'auth';
    agentList = {
      code: 0,
      stdout: '256 SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg Hetzner (ED25519)\n',
      stderr: '',
    };
    try {
      const answer = await call<CloneAnswer>(
        'repos:clone',
        cloneReq({ id: 'h10', parent: join(hostHome, 'refused-agent'), hostId: 'build-box' }),
      );
      expect(answer.code).toBe('EAGENTREFUSED');
      expect(answer.error).toContain(
        'refused the key "Hetzner" that build-box got from this computer\'s ssh agent',
      );
      expect(answer.error).toContain('~/.ssh/id_rsa');
    } finally {
      agentList = { code: 2, stdout: '', stderr: 'no agent' };
    }
  });

  it("says when the host has not accepted the server's host key", async () => {
    mode = 'hostkey';
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h4', parent: join(hostHome, 'hk'), hostId: 'build-box' }),
    );
    expect(answer).toMatchObject({ code: 'EHOSTKEY' });
    expect(answer.error).toMatch(/build-box has not accepted github\.test's host key/);
  });

  it('reports a host that went away mid-clone without removing anything there', async () => {
    mode = 'down';
    const parent = join(hostHome, 'dropped');
    const answer = await call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h5', parent, hostId: 'build-box' }),
    );
    expect(answer.code).toBe('EHOSTDOWN');
    expect(answer.error).toMatch(/became unreachable during the clone/);
    // Outcome unknown: the folder stays for the user to look at.
    expect(existsSync(parent)).toBe(true);
  });

  it('cancels a clone on the host', async () => {
    mode = 'hang';
    const pending = call<CloneAnswer>(
      'repos:clone',
      cloneReq({ id: 'h6', parent: join(hostHome, 'cancel'), hostId: 'build-box' }),
    );
    await vi.waitFor(() => expect(gitRun()).toBeTruthy());
    await call('repos:cancelClone', { id: 'h6' });
    expect(await pending).toEqual({ error: 'The clone was cancelled.', code: 'ECANCELED' });
  });

  it('keeps refusing a host this machine cannot run on, before touching anything', async () => {
    const parent = join(scratch, 'named-host');
    for (const channel of ['repos:clone', 'repos:target']) {
      expect(
        await call<CloneAnswer>(channel, cloneReq({ id: 'h7', parent, hostId: 'other-box' })),
      ).toEqual({
        error: 'Clone in a terminal on the server, then add the folder.',
        code: 'EREMOTE',
      });
    }
    expect(existsSync(parent)).toBe(false);
    expect(runs).toEqual([]);
  });

  it('refuses a folder of one host named for another, an option-shaped host and a relative parent', async () => {
    for (const bad of [
      cloneReq({ id: 'h8', parent: join(hostHome, 'x'), hostId: 'other-box' }),
      cloneReq({ id: 'h8', parent: join(hostHome, 'x'), hostId: '-oProxyCommand=x' }),
      cloneReq({ id: 'h8', parent: 'relative', hostId: 'build-box' }),
      cloneReq({ id: 'h8', parent: join(hostHome, 'x'), hostId: 'build-box', transport: 'git' }),
    ]) {
      expect((await call<CloneAnswer>('repos:clone', bad)).code, JSON.stringify(bad)).toBe(
        'EINVAL',
      );
    }
    expect(runs).toEqual([]);
  });
});

describe('repos:cloneFromProject (Run on)', () => {
  const runs: { file: string; args: string[]; opts: ExecOptions }[] = [];
  /** Holds the host-key step open (a slow host). */
  let trustGate: Promise<void> = Promise.resolve();
  let hostHome: string;
  let restore: (() => void)[] = [];
  let project: string;

  // git refuses an option-shaped value on its command line - written into
  // the config file instead, as a hostile repo would carry it.
  const setOrigin = (url: string): void => {
    if (!url.startsWith('-')) {
      execFileSync('git', ['config', 'remote.origin.url', url], { cwd: project });
      return;
    }
    const file = join(project, '.git', 'config');
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(/(\[remote "origin"\]\n\s*url = ).*/, `$1${url}`),
    );
  };

  beforeAll(() => {
    hostHome = join(scratch, 'run-on-home');
    mkdirSync(hostHome);
    project = join(scratch, 'laptop-acme');
    mkdirSync(project);
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'remote', 'add', 'origin', 'https://github.test/acme/production-pipeline.git');
  });
  beforeEach(async () => {
    runs.length = 0;
    const {
      localRuntime: local,
      setHostRuntimeLookup,
      setRuntimeResolver,
    } = await import('@main/host-runtime');
    const host: HostRuntime = {
      ...local,
      remote: { hostId: 'build-box', label: () => 'build-box' },
      exec: async (file, args, opts = {}) => {
        runs.push({ file, args, opts });
        if (file === 'sh') {
          await trustGate;
          return { code: 0, stdout: 'added\n', stderr: '' };
        }
        // Never run a clone of an arbitrary URL here: answer like a refusal.
        return { code: 128, stdout: '', stderr: 'fatal: repository not found' };
      },
    };
    restore = [
      setHostRuntimeLookup((id) => (id === 'build-box' ? host : null)),
      setRuntimeResolver((path) => (path?.startsWith(hostHome) ? host : local)),
    ];
  });
  afterEach(() => {
    for (const r of restore.splice(0)) r();
  });

  const req = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'f1',
    projectPath: project,
    hostId: 'build-box',
    parent: join(hostHome, 'src'),
    name: 'production-pipeline',
    ...over,
  });
  const cloned = (): string | undefined => runs.find((r) => r.file === 'git')?.args.at(-2);

  it("clones a provider origin from the provider's own host, over ssh unless asked", async () => {
    await call('repos:cloneFromProject', req());
    expect(cloned()).toBe('git@github.test:acme/production-pipeline.git');
    runs.length = 0;
    await call('repos:cloneFromProject', req({ id: 'f2', transport: 'https' }));
    expect(cloned()).toBe('https://github.test/acme/production-pipeline.git');
    expect(runs.find((r) => r.file === 'git')?.args.slice(0, 5)).toEqual([
      '-c',
      'core.quotepath=false',
      'clone',
      '--progress',
      '--',
    ]);
  });

  it('clones any other origin as read, minus a password written into it', async () => {
    setOrigin('ssh://git@git.example.test:2222/acme/tools.git');
    await call('repos:cloneFromProject', req({ id: 'f3' }));
    expect(cloned()).toBe('ssh://git@git.example.test:2222/acme/tools.git');
    runs.length = 0;
    setOrigin('https://emmaw:s3cret@git.example.test/acme/tools.git');
    await call('repos:cloneFromProject', req({ id: 'f4' }));
    expect(cloned()).toBe('https://git.example.test/acme/tools.git');
    expect(JSON.stringify(runs)).not.toContain('s3cret');
  });

  it("makes a hosting service's pinned host keys known on the host before cloning from it over ssh", async () => {
    // A fresh server has never talked to bitbucket.org: without its key ssh
    // refuses, and nothing may prompt there (provider-host-keys.ts).
    setOrigin('git@bitbucket.org:acme/tools.git');
    await call('repos:cloneFromProject', req({ id: 'f6' }));
    expect(runs.map((r) => r.file)).toEqual(['sh', 'git']);
    expect(runs[0].args.slice(2, 4)).toEqual(['sh', 'bitbucket.org']);
    expect(runs[0].args.slice(4)).toEqual([...PROVIDER_HOST_KEYS['bitbucket.org']]);
    runs.length = 0;
    // A server double0 holds no key for, or https, gets no such step.
    setOrigin('ssh://git@git.example.test/acme/tools.git');
    await call('repos:cloneFromProject', req({ id: 'f7' }));
    expect(runs.map((r) => r.file)).toEqual(['git']);
  });

  it('stops at Cancel during the host-key step - git never runs', async () => {
    setOrigin('git@bitbucket.org:acme/tools.git');
    let open!: () => void;
    trustGate = new Promise((r) => (open = r));
    const pending = call<CloneAnswer>('repos:cloneFromProject', req({ id: 'f8' }));
    await vi.waitFor(() => expect(runs.map((r) => r.file)).toEqual(['sh']));
    await call('repos:cancelClone', { id: 'f8' });
    open();
    trustGate = Promise.resolve();
    expect(await pending).toEqual({ error: 'The clone was cancelled.', code: 'ECANCELED' });
    expect(runs.map((r) => r.file)).toEqual(['sh']);
  });

  it('refuses ext::, file://, a local path and an option-shaped origin - nothing runs on the host', async () => {
    for (const origin of [
      'ext::sh -c touch% /tmp/pwned',
      'ext::nc%Sevil.example%S22',
      'file:///srv/git/acme.git',
      '/srv/git/acme.git',
      '@main/acme.git',
      '-uhttps://evil.example/x',
      '--upload-pack=touch /tmp/pwned',
      'C:\\repos\\acme',
      'git://git.example.test/acme.git',
    ]) {
      setOrigin(origin);
      const answer = await call<CloneAnswer>('repos:cloneFromProject', req({ id: 'f5' }));
      expect(answer.code, origin).toBe('EINVAL');
    }
    expect(runs).toEqual([]);
  });

  it('refuses untrusted senders, bad payloads and a project that is not on this computer', async () => {
    setOrigin('https://github.test/acme/production-pipeline.git');
    expect((await call<CloneAnswer>('repos:cloneFromProject', req(), foreign)).code).toBe('EACCES');
    for (const bad of [
      req({ hostId: undefined }),
      req({ hostId: '-oProxyCommand=x' }),
      req({ name: '-c' }),
      req({ name: '@main/up' }),
      req({ parent: 'relative' }),
      req({ projectPath: 'relative' }),
      req({ transport: 'ftp' }),
      req({ projectPath: join(hostHome, 'acme') }),
      req({ id: '' }),
    ]) {
      expect(
        (await call<CloneAnswer>('repos:cloneFromProject', bad)).code,
        JSON.stringify(bad),
      ).toBe('EINVAL');
    }
    expect(runs).toEqual([]);
  });
});
