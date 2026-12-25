import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import nodePath from 'node:path';
import {
  localRuntime,
  setLocalPathForTest,
  setRuntimeResolver,
  type ExecOptions,
  type HostRuntime,
} from '../../../src/main/host-runtime';
import { envOverlay, unreachableRuntime } from './remote-runtime';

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

const { registerGitIpc } = await import('../../../src/main/git');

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
  dispose = registerGitIpc({ hostPlatform: () => hostPlatform.value });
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

// What the user ticked in New Session, copied from THIS
// computer's checkout into a new worktree on the host.
describe('seed from this computer', () => {
  let laptop: string;
  let wt: string;
  const lgit = (...args: string[]) => execFileSync('git', args, { cwd: laptop, encoding: 'utf8' });

  beforeAll(() => {
    laptop = realpathSync(mkdtempSync(join(tmpdir(), 'd0-laptop-')));
    lgit('init', '-q', '-b', 'main');
    writeFileSync(join(laptop, '.gitignore'), '.env\nnode_modules/\nconfig/\n');
    writeFileSync(join(laptop, '.env'), 'TOKEN=acme\n');
    mkdirSync(join(laptop, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(laptop, 'node_modules', 'left-pad', 'index.js'), 'native');
    mkdirSync(join(laptop, 'config', 'node_modules'), { recursive: true });
    writeFileSync(join(laptop, 'config', 'master.key'), 'k3y');
    writeFileSync(join(laptop, 'config', 'node_modules', 'x.js'), 'x');
    symlinkSync('/etc/hosts', join(laptop, 'config', 'hosts-link'));
  });
  afterAll(() => rmSync(laptop, { recursive: true, force: true }));
  beforeEach(() => {
    wt = join(repo, '.worktree', `seed-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(wt, { recursive: true });
    hostPlatform.value = 'linux-x64';
  });

  it('copies the ticked files owner-only and refuses build output across platforms', async () => {
    writeFileSync(join(wt, '.env'), 'TOKEN=from-the-host-seed\n');
    const res = await invoke('git:seedFromLocal', {
      sourceRoot: laptop,
      worktreePath: wt,
      paths: ['.env', 'config/', 'node_modules/', '../escape', '.worktree/x'],
    });
    if (`${process.platform}-${process.arch}` === 'linux-x64') return; // same platform here
    expect(res).toEqual({
      copied: ['.env', 'config/'],
      skipped: [
        '../escape',
        '.worktree/x',
        'node_modules/',
        'config/hosts-link',
        'config/node_modules/',
      ],
      errors: [],
    });
    // The laptop's file wins over the host seed's for a path the user ticked.
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TOKEN=acme\n');
    expect(readFileSync(join(wt, 'config', 'master.key'), 'utf8')).toBe('k3y');
    expect(statSync(join(wt, '.env')).mode & 0o777).toBe(0o600);
    expect(statSync(join(wt, 'config', 'master.key')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(wt, 'node_modules'))).toBe(false);
    expect(existsSync(join(wt, 'config', 'node_modules'))).toBe(false);
    expect(existsSync(join(wt, 'config', 'hosts-link'))).toBe(false);
  });

  it('copies build output when the host is the same platform as this computer', async () => {
    hostPlatform.value = `${process.platform}-${process.arch}`;
    const res = await invoke('git:seedFromLocal', {
      sourceRoot: laptop,
      worktreePath: wt,
      paths: ['node_modules/'],
    });
    expect(res).toEqual({ copied: ['node_modules/'], skipped: [], errors: [] });
    expect(readFileSync(join(wt, 'node_modules', 'left-pad', 'index.js'), 'utf8')).toBe('native');
  });

  it('counts a host whose platform is not known yet as another platform', async () => {
    hostPlatform.value = null;
    const res = await invoke('git:seedFromLocal', {
      sourceRoot: laptop,
      worktreePath: wt,
      paths: ['node_modules/'],
    });
    expect(res).toMatchObject({ copied: [], skipped: ['node_modules/'] });
  });

  it('refuses a source that is a folder inside the checkout, or on the host', async () => {
    expect(
      await invoke('git:seedFromLocal', {
        sourceRoot: join(laptop, 'config'),
        worktreePath: wt,
        paths: ['master.key'],
      }),
    ).toEqual({ error: 'The source is not a repository root', code: 'EINVAL' });
    expect(
      await invoke('git:seedFromLocal', { sourceRoot: repo, worktreePath: wt, paths: ['a.txt'] }),
    ).toEqual({ error: 'The source must be a folder on this computer', code: 'EINVAL' });
    expect(existsSync(join(wt, 'master.key'))).toBe(false);
  });

  it('answers EHOSTDOWN for a host that is not connected', async () => {
    expect(
      await invoke('git:seedFromLocal', {
        sourceRoot: laptop,
        worktreePath: '/gone-host/acme/.worktree/x',
        paths: ['.env'],
      }),
    ).toMatchObject({ code: 'EHOSTDOWN' });
  });
});
