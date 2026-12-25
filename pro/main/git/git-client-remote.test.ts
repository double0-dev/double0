import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import nodePath from 'node:path';
import {
  localRuntime,
  setLocalPathForTest,
  setRuntimeResolver,
  type ExecOptions,
  type HostRuntime,
} from '@main/host-runtime';
import { envOverlay, unreachableRuntime } from '../hosts/remote-runtime';
import {
  PROVIDER_HOST_KEYS,
  hasPinnedKeys,
  trustProviderHostKey,
} from '../hosts/provider-host-keys';
import { setGitRemoteHooks } from '@main/git-remote-hooks';

/**
 * git.ts on a remote host: every
 * handler runs against a `HostRuntime` that SAYS it is remote and records
 * what it is asked - here backed by this machine's git on a real scratch
 * repo, so the handlers' parsing still runs for real. What is asserted is
 * what crosses to the host: no laptop env, no integration auth, the
 * no-prompt env for background fetches, the host's trash and a git-dir watch.
 */
const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const osTrash: string[] = [];

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'double0-git-remote-test-userdata') },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    on: vi.fn(),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  net: { fetch: vi.fn() },
  shell: {
    trashItem: async (path: string) => {
      osTrash.push(path);
    },
    openExternal: vi.fn(),
  },
}));

const { registerGitIpc } = await import('@main/git');
const { registerGitClientIpc } = await import('./git-client');

const trustedEvent = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return {
    senderFrame: mainFrame,
    sender: { mainFrame, id: 1, isDestroyed: () => false, send: vi.fn() },
  };
})();

const invoke = async <T = Record<string, unknown>>(channel: string, payload: unknown): Promise<T> =>
  (await handlers.get(channel)!(trustedEvent, payload)) as T;

type Call = { args: string[]; env: NodeJS.ProcessEnv };
const calls: Call[] = [];
const hostTrash: string[] = [];
const watches: Array<{ path: string; kind?: string }> = [];
const refuseWatch = { on: false };
const mkdtemps: string[] = [];
type Answer = { code: number; stdout: string; stderr: string };
/** A scripted answer for a git subcommand, instead of running it (a list answers in turn). */
const scripted = new Map<string, Answer | Answer[]>();
/** The provider host-key script's runs (provider-host-keys.ts) - never run here. */
const trustRuns: string[][] = [];
const trustAnswer = { stdout: 'added\n', code: 0 };
/** The scratch repo read as THIS machine's (the same recording exec, no `remote`). */
const asLocal = { on: false };

/** A run on the "host": the overlay laid over this process's env, as the daemon lays it over its own. */
const hostRuntime: HostRuntime = {
  ...localRuntime,
  remote: { hostId: 'build-box', label: () => 'build-box' },
  exec: async (file: string, args: string[], opts: ExecOptions = {}) => {
    // What would cross to the host: remote-runtime.ts composes exactly this.
    const sent = { ...envOverlay(opts.env), ...opts.overlayEnv };
    // The known_hosts script would write to THIS machine's ~/.ssh: answer it.
    if (file === 'sh') {
      trustRuns.push(args.slice(3));
      return { code: trustAnswer.code, stdout: trustAnswer.stdout, stderr: '' };
    }
    calls.push({ args, env: sent });
    const sub = args[2];
    const canned = scripted.get(sub);
    if (Array.isArray(canned) && canned.length > 0) return canned.shift()!;
    if (canned && !Array.isArray(canned)) return canned;
    return localRuntime.exec(file, args, {
      cwd: opts.cwd,
      input: opts.input,
      env: { ...process.env, ...sent },
    });
  },
  fs: {
    ...localRuntime.fs,
    mkdtemp: (async (prefix: string) => {
      mkdtemps.push(prefix);
      return mkdtempSync(join(tmpdir(), 'reword-host-'));
    }) as HostRuntime['fs']['mkdtemp'],
  },
  watch: (path, opts) => {
    watches.push({ path, kind: opts?.kind });
    const w = localRuntime.watch(path, { recursive: false });
    if (refuseWatch.on) {
      const refused = Object.assign(new Error('watch refused'), { code: 'ENOENT' });
      const ready = Promise.reject(refused);
      ready.catch(() => undefined);
      Object.assign(w, { ready, hints: [] });
    }
    return w;
  },
  trash: async (path: string) => {
    hostTrash.push(path);
    rmSync(path, { force: true });
  },
};

/** build-box's `<os>-<arch>` as its facts say (null = not known yet). */
const hostPlatform = { value: null as string | null };
let repo: string;
let dispose: () => void;
let restore: () => void;

beforeAll(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'd0-git-remote-')));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Emma Wilson',
        GIT_AUTHOR_EMAIL: 'emmaw@example.com',
        GIT_COMMITTER_NAME: 'Emma Wilson',
        GIT_COMMITTER_EMAIL: 'emmaw@example.com',
      },
    });
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  // The repo's own identity, for the commits the handlers make (Reword's
  // rebase): a CI machine has no global one, and unlike macOS, Linux git
  // cannot make one up - "Committer identity unknown" (v0.7.5's Linux check).
  git('config', 'user.name', 'Emma Wilson');
  git('config', 'user.email', 'emmaw@example.com');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  restore = setRuntimeResolver((path) =>
    path?.startsWith('/gone-host/')
      ? unreachableRuntime('other-box')
      : path?.startsWith(repo)
        ? asLocal.on
          ? { ...hostRuntime, remote: undefined }
          : hostRuntime
        : localRuntime,
  );
  // The hosts register the provider host-key retry.
  setGitRemoteHooks({ hasPinnedKeys, trustProviderHostKey });
  const disposeCore = registerGitIpc({ hostPlatform: () => hostPlatform.value });
  const disposeClient = registerGitClientIpc();
  dispose = () => {
    disposeClient();
    disposeCore();
  };
});

afterAll(() => {
  dispose();
  restore();
  rmSync(repo, { recursive: true, force: true });
});

beforeEach(() => {
  calls.length = 0;
  scripted.clear();
});

// The git client's handlers (pro/main/git/git-client.ts) over the same real
// repos as core's git-remote.test.ts - both halves registered, as the app does.

describe('git on a remote host', () => {
  it("sends only git's own switches - never this machine's PATH, HOME or integration auth", async () => {
    const st = await invoke<{ status?: { branch: string } }>('git:status', { cwd: repo });
    expect(st.status?.branch).toBe('main');
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.env).not.toHaveProperty('PATH');
      expect(c.env).not.toHaveProperty('HOME');
      expect(c.env).not.toHaveProperty('GIT_ASKPASS');
      expect(c.env).not.toHaveProperty('GIT_SSH_COMMAND');
      expect(c.env).toMatchObject({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
    }
  });

  it('gives a background fetch nothing that could prompt, and the FETCH button a plain run', async () => {
    scripted.set('fetch', { code: 0, stdout: '', stderr: '' });
    expect(await invoke('git:fetch', { cwd: repo, background: true })).toEqual({ ok: true });
    expect(calls.at(-1)!.env).toMatchObject({
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: '0',
      DISPLAY: '',
    });
    expect(await invoke('git:fetch', { cwd: repo })).toEqual({ ok: true });
    expect(calls.at(-1)!.env).not.toHaveProperty('GIT_ASKPASS');
  });

  it("says whose credentials were refused when a push fails on the host's auth", async () => {
    scripted.set('push', {
      code: 128,
      stdout: '',
      stderr:
        'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n',
    });
    expect(await invoke('git:push', { cwd: repo })).toEqual({
      error:
        "build-box's credentials were refused. Push from a terminal on build-box, or turn on Forward SSH agent in Settings › Hosts.",
      code: 'EREMOTEAUTH',
    });
    // Any other failure keeps git's own words.
    scripted.set('push', {
      code: 1,
      stdout: '',
      stderr: 'error: src refspec nope does not match any\n',
    });
    const other = await invoke<{ error: string; code?: string }>('git:push', { cwd: repo });
    expect(other.code).toBeUndefined();
    expect(other.error).toMatch(/src refspec/);
  });

  it("discards an untracked file into the host's trash, never this machine's bin", async () => {
    writeFileSync(join(repo, 'scratch.txt'), 'x');
    expect(await invoke('git:discardFiles', { cwd: repo, paths: ['scratch.txt'] })).toEqual({
      ok: true,
    });
    expect(hostTrash).toEqual([join(repo, 'scratch.txt')]);
    expect(osTrash).toEqual([]);
    expect(existsSync(join(repo, 'scratch.txt'))).toBe(false);
  });

  it('watches the git dir as a git dir (shallow on the host)', async () => {
    expect(await invoke('git:watch', { root: repo })).toEqual({ ok: true });
    expect(watches.at(-1)).toEqual({ path: join(repo, '.git'), kind: 'gitdir' });
    await invoke('git:unwatch', { root: repo });
    // A watch the host refused is an error - and leaves nothing behind.
    refuseWatch.on = true;
    expect(await invoke('git:watch', { root: repo })).toEqual({
      error: 'watch refused',
      code: 'ENOENT',
    });
    refuseWatch.on = false;
    expect(await invoke('git:watch', { root: repo })).toEqual({ ok: true });
    await invoke('git:unwatch', { root: repo });
  });

  it("writes Reword's editor files in the host's /tmp, quoted for its POSIX shell", async () => {
    writeFileSync(join(repo, 'b.txt'), 'two\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Emma Wilson',
        '-c',
        'user.email=emmaw@example.com',
        'commit',
        '-q',
        '-m',
        'second',
      ],
      { cwd: repo },
    );
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Emma Wilson',
        '-c',
        'user.email=emmaw@example.com',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'third',
      ],
      { cwd: repo },
    );
    const sha = execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo }).toString().trim();
    const r = await invoke<{ ok?: true; error?: string }>('git:reword', {
      cwd: repo,
      sha,
      subject: 'second, reworded',
    });
    expect(r.error).toBeUndefined();
    expect(mkdtemps).toEqual(['/tmp/double0-reword-']);
    const rebase = calls.find((c) => c.args.includes('rebase'))!;
    expect(rebase.env.GIT_EDITOR).toMatch(/^'.*msg\.sh'$/);
    expect(
      execFileSync('git', ['log', '-1', '--format=%s', 'HEAD~1'], { cwd: repo }).toString().trim(),
    ).toBe('second, reworded');
  });

  const unknownKey = (server: string): Answer => ({
    code: 128,
    stdout: '',
    stderr: `No ED25519 host key is known for ${server} and you have requested strict checking.\nHost key verification failed.\nfatal: Could not read from remote repository.\n`,
  });

  it("makes a hosting service's pinned keys known on the host and runs the push again", async () => {
    trustRuns.length = 0;
    trustAnswer.stdout = 'added\n';
    const ok = { code: 0, stdout: '', stderr: '' };
    scripted.set('push', [unknownKey('github.com'), ok]);
    expect(await invoke('git:push', { cwd: repo })).toEqual({ ok: true });
    expect(trustRuns).toEqual([['github.com', ...PROVIDER_HOST_KEYS['github.com']]]);
    expect(calls.filter((c) => c.args[2] === 'push')).toHaveLength(2);
  });

  it('answers the first refusal, run once, when the host-key step fails there', async () => {
    trustRuns.length = 0;
    calls.length = 0;
    trustAnswer.code = 5;
    trustAnswer.stdout = '';
    scripted.set('fetch', [unknownKey('github.com'), { code: 0, stdout: '', stderr: '' }]);
    expect(await invoke('git:fetch', { cwd: repo })).toMatchObject({ code: 'EHOSTKEY' });
    expect(trustRuns).toHaveLength(1);
    expect(calls.filter((c) => c.args[2] === 'fetch')).toHaveLength(1);
    trustAnswer.code = 0;
    trustAnswer.stdout = 'added\n';
  });

  it("never runs the host-key step for a repo on this machine - it would write this machine's ~/.ssh", async () => {
    trustRuns.length = 0;
    asLocal.on = true;
    try {
      scripted.set('push', unknownKey('github.com'));
      const r = await invoke<{ error?: string }>('git:push', { cwd: repo });
      expect(r.error).toBeTruthy();
      expect(trustRuns).toEqual([]);
    } finally {
      asLocal.on = false;
    }
  });

  it('says when the host has not accepted the git server s host key - not refused credentials', async () => {
    trustRuns.length = 0;
    // The host already lists github.com (another key): nothing is replaced or re-run.
    trustAnswer.stdout = 'known\n';
    calls.length = 0;
    scripted.set('push', unknownKey('github.com'));
    expect(await invoke('git:push', { cwd: repo })).toEqual({
      error:
        "build-box has not accepted github.com's host key - ssh to it once from a terminal there.",
      code: 'EHOSTKEY',
    });
    expect(calls.filter((c) => c.args[2] === 'push')).toHaveLength(1);
    // A server double0 holds no key for is not touched at all.
    trustRuns.length = 0;
    scripted.set('push', unknownKey('git.example.com'));
    expect(await invoke('git:push', { cwd: repo })).toMatchObject({ code: 'EHOSTKEY' });
    expect(trustRuns).toEqual([]);
    trustAnswer.stdout = 'added\n';
  });

  it('words a refused pull and FETCH the same way', async () => {
    const denied = {
      code: 128,
      stdout: '',
      stderr: 'fatal: Authentication failed for https://example.com/acme.git\n',
    };
    scripted.set('pull', denied);
    scripted.set('fetch', denied);
    for (const [channel, payload] of [
      ['git:pull', { cwd: repo }],
      ['git:fetch', { cwd: repo }],
    ] as const) {
      expect(await invoke(channel, payload)).toMatchObject({ code: 'EREMOTEAUTH' });
    }
  });

  it('prunes with nothing that could prompt (a background run)', async () => {
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/acme.git'], { cwd: repo });
    scripted.set('remote', { code: 0, stdout: 'origin\n', stderr: '' });
    await invoke('git:pruneRemotes', { cwd: repo });
    const prune = calls.filter((c) => c.args.includes('prune'));
    expect(prune.length).toBeGreaterThan(0);
    for (const c of prune) expect(c.env).toMatchObject({ GIT_ASKPASS: '', GCM_INTERACTIVE: '0' });
  });

  it("discards every untracked file into the host's trash", async () => {
    hostTrash.length = 0;
    writeFileSync(join(repo, 'n1.txt'), 'x');
    writeFileSync(join(repo, 'n2.txt'), 'x');
    await invoke('git:discardAll', { cwd: repo });
    expect(hostTrash.sort()).toEqual(
      expect.arrayContaining([join(repo, 'n1.txt'), join(repo, 'n2.txt')]),
    );
    expect(osTrash).toEqual([]);
  });

  it('keeps a host path POSIX on a Windows client (the repo root git reports)', async () => {
    const restoreLocal = setLocalPathForTest(nodePath.win32);
    try {
      // nativePath would turn it into C:-style backslashes - only for local repos.
      expect(await invoke('git:repoRoot', { cwd: repo })).toEqual({ root: repo });
      const st = await invoke<{ status?: { repo: boolean } }>('git:status', { cwd: repo });
      expect(st.status?.repo).toBe(true);
    } finally {
      restoreLocal();
    }
  });

  it('answers EHOSTDOWN - not "git failed" - for a host that is not connected', async () => {
    expect(await invoke('git:status', { cwd: '/gone-host/acme' })).toEqual({
      error: 'Host is unreachable',
      code: 'EHOSTDOWN',
    });
    expect(await invoke('git:watch', { root: '/gone-host/acme' })).toMatchObject({
      code: 'EHOSTDOWN',
    });
  });
});
