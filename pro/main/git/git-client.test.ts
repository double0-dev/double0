import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import type { GitIgnoredEntry } from '@main/git-types';

/**
 * Integration tests for the git bridge, run against real throwaway repositories
 * in a temp dir.
 *
 * These drive the ACTUAL ipcMain handlers rather than extracted helpers, so the
 * sender-trust check and the payload validation are covered along with the git
 * work itself - the handlers are what the renderer reaches, and validation bugs
 * (an option-shaped ref, a path outside the repo) are exactly what matters here.
 *
 * Electron is stubbed: `ipcMain.handle` records handlers so the tests can invoke
 * them, and `shell.trashItem` stands in for the OS trash (discard/delete paths
 * would otherwise move real files to the user's Bin).
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const trashed: string[] = [];

// Every OS watcher `git:watch` holds open - `watch` is wrapped so a test can
// see one that leaked (opened, and never closed by any unwatch).
const { openWatchers } = vi.hoisted(() => ({ openWatchers: new Set<unknown>() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const watch = ((...args: Parameters<typeof actual.watch>) => {
    const watcher = actual.watch(...args);
    openWatchers.add(watcher);
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      openWatchers.delete(watcher);
      close();
    };
    return watcher;
  }) as typeof actual.watch;
  return { ...actual, watch };
});

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'double0-git-test-userdata') },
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
      trashed.push(path);
      rmSync(path, { recursive: true, force: true });
    },
    openExternal: vi.fn(),
  },
}));

const { registerGitIpc } = await import('@main/git');
const { registerGitClientIpc } = await import('./git-client');

/** A sender the real isTrustedSender() accepts: main frame, app origin. */
const trustedEvent = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
})();

const invoke = async <T = Record<string, unknown>>(
  channel: string,
  payload: unknown,
  event: unknown = trustedEvent,
): Promise<T> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return (await handler(event, payload)) as T;
};

// --- repo fixtures ------------------------------------------------------------

let root: string;
let disposeIpc: () => void;

/** Run git in a fixture repo, ignoring the user's own global/system config so
 * the fixtures are identical on every machine. stderr is dropped - git narrates
 * ordinary success there ("Switched to a new branch…") and would drown the
 * test output. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });

const write = (cwd: string, rel: string, body: string): void => {
  const full = join(cwd, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body);
};

/** A repo with one commit ("first"), on a known branch, with identity set. */
function makeRepo(name: string): string {
  const dir = mkdtempSync(join(root, `${name}-`));
  git(dir, 'init', '--initial-branch=main');
  git(dir, 'config', 'user.name', 'Emma Wilson');
  git(dir, 'config', 'user.email', 'emmaw@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  // The handlers under test run the user's git WITH its config, and Git for
  // Windows ships `core.autocrlf=true` system-wide: checkouts came back `\r\n`
  // and a clean tree read as modified. The repo's own setting wins.
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, 'README.md', '# production-pipeline\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'first');
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'double0-git-'));
  const disposeCore = registerGitIpc();
  const disposeClient = registerGitClientIpc();
  disposeIpc = () => {
    disposeClient();
    disposeCore();
  };
});

afterAll(() => {
  disposeIpc();
  rmSync(root, { recursive: true, force: true });
});

let repo: string;
beforeEach(() => {
  repo = makeRepo('repo');
  trashed.length = 0;
});

// --- guards -------------------------------------------------------------------

// The git client's handlers (pro/main/git/git-client.ts) over the same real
// repos as core's git.test.ts - both halves registered, as the app does.

type Status = {
  repo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: {
    path: string;
    index: string;
    worktree: string;
    untracked: boolean;
    conflicted: boolean;
    origPath?: string;
  }[];
  userName: string | null;
  userEmail: string | null;
  operation?: string | null;
  headPushed?: boolean;
};

const statusOf = async (cwd = repo): Promise<Status> =>
  (await invoke<{ status: Status }>('git:status', { cwd })).status;

describe('git:status', () => {
  it('reads a clean repo', async () => {
    const status = await statusOf();
    expect(status).toMatchObject({ repo: true, branch: 'main', files: [] });
    expect(status.userName).toBe('Emma Wilson');
    expect(status.userEmail).toBe('emmaw@example.com');
  });

  it('sees an unstaged edit', async () => {
    write(repo, 'README.md', '# changed\n');
    const status = await statusOf();
    expect(status.files).toEqual([
      { path: 'README.md', index: ' ', worktree: 'M', untracked: false, conflicted: false },
    ]);
  });

  it('sees a staged edit', async () => {
    write(repo, 'README.md', '# changed\n');
    git(repo, 'add', '-A');
    expect((await statusOf()).files[0]).toMatchObject({ index: 'M', worktree: ' ' });
  });

  it('sees an untracked file', async () => {
    write(repo, 'new.ts', 'export {};\n');
    expect((await statusOf()).files[0]).toMatchObject({ path: 'new.ts', untracked: true });
  });

  it('lists every file inside an untracked folder, not the folder', async () => {
    // Without --untracked-files=all git collapses a brand-new directory into a
    // single `docs/` entry: the Changes list showed a folder row whose diff
    // could not open, and a second file in the same folder was invisible.
    write(repo, 'docs/deploy.md', '# deploy\n');
    write(repo, 'docs/guide/setup.md', '# setup\n');
    expect((await statusOf()).files.map((f) => f.path)).toEqual([
      'docs/deploy.md',
      'docs/guide/setup.md',
    ]);
  });

  it('sees a staged rename with its original path', async () => {
    git(repo, 'mv', 'README.md', 'DOCS.md');
    const file = (await statusOf()).files[0] as { path: string; origPath?: string };
    expect(file.path).toBe('DOCS.md');
    expect(file.origPath).toBe('README.md');
  });

  it('keeps spaces in paths', async () => {
    write(repo, 'design notes.md', 'hi\n');
    expect((await statusOf()).files.map((f) => f.path)).toContain('design notes.md');
  });

  it('reports no upstream for a local-only branch', async () => {
    const status = await statusOf();
    expect(status.upstream).toBeNull();
    expect(status).toMatchObject({ ahead: 0, behind: 0 });
  });
});

/** A sender the trust check refuses: a frame from outside the app origin. */
const foreignEvent = (() => {
  const mainFrame = { url: 'https://evil.example/index.html' };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 2 } };
})();

describe('ignored entries', () => {
  const commitIgnores = (body: string): void => {
    write(repo, '.gitignore', body);
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-m', 'ignore');
  };

  it('lists what the checkout ignores - folders as one entry - and locks .worktree/', async () => {
    commitIgnores('.env\nnode_modules/\ncoverage/\n.worktree/\n*.local\n');
    write(repo, '.env', 'SECRET=1\n');
    write(repo, 'node_modules/left-pad/index.js', 'module.exports = 1\n');
    write(repo, 'packages/api/.env.local', 'PORT=4000\n');
    write(repo, 'notes.txt', 'untracked but not ignored\n');
    const wt = join(repo, '.worktree', 'fix-auth');
    await invoke('git:worktreeAdd', { cwd: repo, path: wt, branch: 'fix-auth' });

    // Asked from a subfolder: the list is always relative to the repo root.
    const res = await invoke<{ root: string; entries: GitIgnoredEntry[] }>('git:ignoredEntries', {
      cwd: join(repo, 'packages'),
      sizes: true,
    });
    expect(res.root).toBe(realpathSync(repo));
    expect(res.entries.map((e) => e.path)).toEqual([
      '.env',
      '.worktree/',
      'node_modules/',
      'packages/api/.env.local',
    ]);
    expect(res.entries[0]).toEqual({ path: '.env', kind: 'file' });
    expect(res.entries[1]).toEqual({ path: '.worktree/', kind: 'dir', locked: 'never copied' });
    expect(res.entries[2].kind).toBe('dir');
    if (process.platform !== 'win32') expect(res.entries[2].bytes).toBeGreaterThan(0);
    // Sizes are opt-in - the project list never pays for a du per folder.
    const plain = await invoke<{ entries: GitIgnoredEntry[] }>('git:ignoredEntries', { cwd: repo });
    expect(plain.entries[2]).toEqual({ path: 'node_modules/', kind: 'dir' });
  });

  it('answers root null for a folder in no repository', async () => {
    const plain = mkdtempSync(join(root, 'plain-'));
    expect(await invoke('git:ignoredEntries', { cwd: plain })).toEqual({ root: null, entries: [] });
  });

  it('rejects a foreign sender and a missing cwd', async () => {
    expect(await invoke('git:ignoredEntries', { cwd: repo }, foreignEvent)).toEqual({
      error: 'Untrusted sender',
      code: 'EACCES',
    });
    expect(await invoke('git:ignoredEntries', {})).toEqual({
      error: 'Invalid path',
      code: 'EINVAL',
    });
  });
});

describe('sender + payload guards', () => {
  const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

  it('refuses a call from a frame that is not the app', async () => {
    expect(await invoke('git:status', { cwd: repo }, untrusted)).toMatchObject({ code: 'EACCES' });
  });

  it('refuses a call from a subframe even on the app origin', async () => {
    const mainFrame = { url: `${APP_ORIGIN}/index.html` };
    const subframe = { senderFrame: { url: mainFrame.url }, sender: { mainFrame } };
    expect(await invoke('git:status', { cwd: repo }, subframe)).toMatchObject({ code: 'EACCES' });
  });

  it('refuses a missing or non-string cwd', async () => {
    expect(await invoke('git:status', {})).toMatchObject({ code: 'EINVAL' });
    expect(await invoke('git:status', { cwd: 42 })).toMatchObject({ code: 'EINVAL' });
    expect(await invoke('git:status', { cwd: '' })).toMatchObject({ code: 'EINVAL' });
  });

  it('reports a non-repository directory without throwing', async () => {
    const plain = mkdtempSync(join(root, 'plain-'));
    const { status } = await invoke<{ status: { repo: boolean } }>('git:status', { cwd: plain });
    expect(status.repo).toBe(false);
  });

  it('refuses an option-shaped ref instead of passing it to git', async () => {
    // A ref starting with "-" would be read as a git flag.
    const { log } = await invoke<{ log: { commits: unknown[] } }>('git:log', {
      cwd: repo,
      ref: '--upload-pack=touch /tmp/pwned',
    });
    // The bad ref is dropped and the default (--all) walk runs instead.
    expect(log.commits.length).toBeGreaterThan(0);
    expect(existsSync('/tmp/pwned')).toBe(false);
  });

  it('refuses a file outside the repository', async () => {
    const res = await invoke('git:show', { cwd: repo, path: '/etc/hosts' });
    expect(res).toMatchObject({ code: 'EOUTSIDE' });
  });

  it('rejects an unknown apply mode', async () => {
    const res = await invoke('git:applyPatch', { cwd: repo, patch: 'x', mode: 'nonsense' });
    expect(res).toMatchObject({ code: 'EINVAL' });
  });
});

describe('git:log', () => {
  type Log = {
    repo: boolean;
    headSha: string | null;
    commits: { sha: string; parents: string[]; author: string; subject: string; refs: unknown[] }[];
  };
  const logOf = async (payload: Record<string, unknown> = {}): Promise<Log> =>
    (await invoke<{ log: Log }>('git:log', { cwd: repo, ...payload })).log;

  /** Park an otherwise-unreachable commit under a bookkeeping ref the way
   * `git filter-branch` leaves its pre-rewrite backup, plus a notes ref; both
   * are reachable through plain `--all` and must stay out of the graph. */
  const plantBookkeepingRefs = (): string => {
    git(repo, 'checkout', '-b', 'tmp');
    write(repo, 'stale.ts', 'stale\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'pre-rewrite backup');
    const stale = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp');
    git(repo, 'update-ref', 'refs/original/refs/heads/main', stale);
    git(repo, 'notes', 'add', '-m', 'a note', 'HEAD');
    // Sanity: the fixture really is visible to an unscoped walk.
    expect(git(repo, 'log', '--all', '--format=%s')).toContain('pre-rewrite backup');
    return stale;
  };

  it('reads commits newest first with author and subject', async () => {
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const log = await logOf();
    expect(log.commits.map((c) => c.subject)).toEqual(['second', 'first']);
    expect(log.commits[0].author).toBe('Emma Wilson');
    expect(log.headSha).toBe(git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('links each commit to its parent', async () => {
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const log = await logOf();
    expect(log.commits[0].parents).toEqual([log.commits[1].sha]);
    expect(log.commits[1].parents).toEqual([]); // root commit
  });

  it('decorates the checked-out branch', async () => {
    const log = await logOf();
    expect(log.commits[0].refs).toContainEqual({ name: 'main', type: 'branch', head: true });
  });

  it('honours the max-count limit', async () => {
    for (let i = 0; i < 4; i++) {
      write(repo, `f${i}.ts`, `${i}\n`);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', `c${i}`);
    }
    expect((await logOf({ limit: 2 })).commits).toHaveLength(2);
  });

  it('scopes the walk to one ref', async () => {
    git(repo, 'checkout', '-b', 'side');
    write(repo, 'side.ts', 'side\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'side only');
    git(repo, 'checkout', 'main');

    expect((await logOf({ ref: 'main' })).commits.map((c) => c.subject)).toEqual(['first']);
    expect((await logOf({ ref: 'side' })).commits.map((c) => c.subject)).toEqual([
      'side only',
      'first',
    ]);
  });

  it('leaves filter-branch backups and other bookkeeping refs out of the walk', async () => {
    plantBookkeepingRefs();
    expect((await logOf()).commits.map((c) => c.subject)).toEqual(['first']);
  });

  it('leaves the stash and its plumbing commits out of the walk', async () => {
    // A stash is a 3-parent merge whose helper parents ("index on …",
    // "untracked files on …") used to render as live history rows. The graph
    // draws stashes as their own nodes from `stash list` instead.
    write(repo, 'README.md', '# stashed change\n');
    write(repo, 'scratch.txt', 'untracked\n');
    git(repo, 'stash', 'push', '--include-untracked');
    expect(git(repo, 'log', '--all', '--format=%s')).toContain('WIP on');
    const log = await logOf();
    expect(log.commits.map((c) => c.subject)).toEqual(['first']);
    const refNames = log.commits.flatMap((c) => c.refs.map((r) => (r as { name: string }).name));
    expect(refNames).not.toContain('refs/stash');
  });

  it('keeps a stash base from a deleted branch in the walk', async () => {
    // A stash made on a since-deleted branch keeps its base commit alive but
    // unreachable from every branch. The graph needs that chain to hang the
    // stash node on, and the dock's stash click locates it to scroll there.
    git(repo, 'checkout', '-b', 'tmp');
    write(repo, 'tmp.ts', 'work\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'branch work');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    write(repo, 'tmp.ts', 'dirty\n');
    git(repo, 'stash', 'push');
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp');

    const log = await logOf();
    expect(log.commits.map((c) => c.subject)).toEqual(['branch work', 'first']);
    expect(log.commits[0].sha).toBe(base);
    const located = await invoke<{ sha?: string; index?: number }>('git:locate', {
      cwd: repo,
      target: base,
    });
    expect(located).toMatchObject({ sha: base, index: 0 });
  });

  it('reports an empty repo as a repo with no commits', async () => {
    const empty = mkdtempSync(join(root, 'empty-'));
    git(empty, 'init', '--initial-branch=main');
    const { log } = await invoke<{ log: Log }>('git:log', { cwd: empty });
    expect(log).toMatchObject({ repo: true, commits: [], headSha: null });
  });
});

describe('git:logTotal', () => {
  it('counts every reachable commit', async () => {
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    expect(await invoke('git:logTotal', { cwd: repo })).toEqual({ total: 2 });
  });

  it('does not count commits only reachable from bookkeeping refs', async () => {
    git(repo, 'checkout', '-b', 'tmp');
    write(repo, 'stale.ts', 'stale\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'pre-rewrite backup');
    const stale = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp');
    git(repo, 'update-ref', 'refs/original/refs/heads/main', stale);
    expect(await invoke('git:logTotal', { cwd: repo })).toEqual({ total: 1 });
  });

  it('is zero for an empty repo', async () => {
    const empty = mkdtempSync(join(root, 'empty-'));
    git(empty, 'init', '--initial-branch=main');
    expect(await invoke('git:logTotal', { cwd: empty })).toEqual({ total: 0 });
  });
});

describe('git:numstat and git:sessionStats', () => {
  it('counts added and removed lines per file', async () => {
    write(repo, 'README.md', '# production-pipeline\nline two\nline three\n');
    const { entries } = await invoke<{ entries: { path: string; add: number; del: number }[] }>(
      'git:numstat',
      { cwd: repo },
    );
    expect(entries).toEqual([{ path: 'README.md', add: 2, del: 0 }]);
  });

  it('counts staged work too (worktree vs HEAD)', async () => {
    write(repo, 'README.md', '# changed\n');
    git(repo, 'add', '-A');
    const { stats } = await invoke<{ stats: { add: number; del: number } }>('git:sessionStats', {
      cwd: repo,
    });
    expect(stats).toEqual({ add: 1, del: 1 });
  });

  it('is zero on a clean tree', async () => {
    const { stats } = await invoke<{ stats: { add: number; del: number } }>('git:sessionStats', {
      cwd: repo,
    });
    expect(stats).toEqual({ add: 0, del: 0 });
  });

  type Entry = { path: string; add: number | null; del: number | null };
  const statsOf = async (cwd: string): Promise<{ add: number; del: number }> =>
    (await invoke<{ stats: { add: number; del: number } }>('git:sessionStats', { cwd })).stats;
  const entriesOf = async (cwd: string): Promise<Entry[]> =>
    (await invoke<{ entries: Entry[] }>('git:numstat', { cwd })).entries;

  it('counts the lines of new, untracked files as added', async () => {
    // An agent that only wrote new files - a spec and a plan - left a session
    // row with no counts while the Changes list held both files: `diff`
    // against HEAD never sees an untracked file.
    write(repo, '.claude/specs/120-geofence.md', '# Spec\n\nGoal\n');
    write(repo, '.claude/plans/120-geofence.md', '# Plan\nstep');
    expect(await statsOf(repo)).toEqual({ add: 5, del: 0 });
    expect(await entriesOf(repo)).toEqual([
      { path: '.claude/plans/120-geofence.md', add: 2, del: 0 },
      { path: '.claude/specs/120-geofence.md', add: 3, del: 0 },
    ]);
  });

  it('adds new files on top of the tracked diff', async () => {
    write(repo, 'README.md', '# changed\n');
    write(repo, 'src/new.ts', 'export {};\n');
    expect(await statsOf(repo)).toEqual({ add: 2, del: 1 });
    expect(await entriesOf(repo)).toEqual([
      { path: 'README.md', add: 1, del: 1 },
      { path: 'src/new.ts', add: 1, del: 0 },
    ]);
  });

  it('lists a binary new file without counts, and adds nothing for it', async () => {
    writeFileSync(join(repo, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]));
    expect(await statsOf(repo)).toEqual({ add: 0, del: 0 });
    expect(await entriesOf(repo)).toEqual([{ path: 'logo.png', add: null, del: null }]);
  });

  it('lists an oversized new file without reading it', async () => {
    write(repo, 'dump.log', 'line\n'.repeat(500_000));
    expect(await statsOf(repo)).toEqual({ add: 0, del: 0 });
    expect(await entriesOf(repo)).toEqual([{ path: 'dump.log', add: null, del: null }]);
  });

  it('does not count ignored files', async () => {
    write(repo, '.gitignore', 'build/\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'ignore build');
    write(repo, 'build/out.js', 'bundle\n');
    expect(await statsOf(repo)).toEqual({ add: 0, del: 0 });
  });

  it("leaves a nested worktree's files to that worktree", async () => {
    // Without `.worktree/` ignored, git lists a session worktree inside the
    // checkout as one untracked folder - its work is the session's, not the
    // checkout's.
    const wt = join(repo, '.worktree', 'fix-login');
    git(repo, 'worktree', 'add', '-b', 'fix-login', wt);
    write(wt, 'login.ts', 'a\nb\n');
    expect(await statsOf(repo)).toEqual({ add: 0, del: 0 });
    expect(await statsOf(wt)).toEqual({ add: 2, del: 0 });
  });

  it('reads the whole repo from a subfolder, with repo-relative paths', async () => {
    write(repo, 'app/main.ts', 'tracked\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'app');
    write(repo, 'top.txt', 'x\n');
    write(repo, 'app/new.ts', 'y\n');
    // The same paths the status list (porcelain, always repo-relative) keys by.
    expect(await entriesOf(join(repo, 'app'))).toEqual([
      { path: 'app/new.ts', add: 1, del: 0 },
      { path: 'top.txt', add: 1, del: 0 },
    ]);
  });
});

describe('git:commitFiles', () => {
  it('lists the files a commit touched with their letters', async () => {
    write(repo, 'added.ts', 'a\n');
    write(repo, 'README.md', '# changed\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const { files } = await invoke<{ files: { path: string; letter: string }[] }>(
      'git:commitFiles',
      { cwd: repo, sha: git(repo, 'rev-parse', 'HEAD').trim() },
    );
    expect(files).toEqual(
      expect.arrayContaining([
        { path: 'added.ts', letter: 'A' },
        { path: 'README.md', letter: 'M' },
      ]),
    );
  });

  it('reports a rename with its original path', async () => {
    git(repo, 'mv', 'README.md', 'DOCS.md');
    git(repo, 'commit', '-m', 'rename');
    const { files } = await invoke<{
      files: { path: string; origPath?: string; letter: string }[];
    }>('git:commitFiles', { cwd: repo, sha: git(repo, 'rev-parse', 'HEAD').trim() });
    expect(files[0]).toMatchObject({ path: 'DOCS.md', origPath: 'README.md', letter: 'R' });
  });

  it('lists the root commit’s files', async () => {
    const { files } = await invoke<{ files: { path: string }[] }>('git:commitFiles', {
      cwd: repo,
      sha: git(repo, 'rev-list', '--max-parents=0', 'HEAD').trim(),
    });
    expect(files.map((f) => f.path)).toEqual(['README.md']);
  });
});

// --- mutations ----------------------------------------------------------------

describe('git:stage and git:unstage', () => {
  it('stages a modified file', async () => {
    write(repo, 'README.md', '# changed\n');
    expect(await invoke('git:stage', { cwd: repo, paths: ['README.md'] })).toEqual({ ok: true });
    expect((await statusOf()).files[0]).toMatchObject({ index: 'M', worktree: ' ' });
  });

  it('stages a deletion', async () => {
    rmSync(join(repo, 'README.md'));
    await invoke('git:stage', { cwd: repo, paths: ['README.md'] });
    expect((await statusOf()).files[0]).toMatchObject({ index: 'D' });
  });

  it('unstages back to the worktree', async () => {
    write(repo, 'README.md', '# changed\n');
    await invoke('git:stage', { cwd: repo, paths: ['README.md'] });
    expect(await invoke('git:unstage', { cwd: repo, paths: ['README.md'] })).toEqual({ ok: true });
    expect((await statusOf()).files[0]).toMatchObject({ index: ' ', worktree: 'M' });
  });

  it('unstages a brand-new file on an unborn branch', async () => {
    // `restore --staged` has no HEAD to restore from here; the handler falls
    // back to dropping the index entry.
    const fresh = mkdtempSync(join(root, 'unborn-'));
    git(fresh, 'init', '--initial-branch=main');
    write(fresh, 'a.ts', 'a\n');
    git(fresh, 'add', '-A');
    expect(await invoke('git:unstage', { cwd: fresh, paths: ['a.ts'] })).toEqual({ ok: true });
    expect((await statusOf(fresh)).files[0]).toMatchObject({ untracked: true });
  });

  it('is a no-op for an empty path list', async () => {
    expect(await invoke('git:stage', { cwd: repo, paths: [] })).toEqual({ ok: true });
  });
});

describe('git:commit', () => {
  it('commits the staged work with a summary', async () => {
    write(repo, 'a.ts', 'a\n');
    await invoke('git:stage', { cwd: repo, paths: ['a.ts'] });
    expect(await invoke('git:commit', { cwd: repo, summary: 'Add a' })).toEqual({ ok: true });
    expect(git(repo, 'log', '-1', '--pretty=%s').trim()).toBe('Add a');
    expect((await statusOf()).files).toEqual([]);
  });

  it('appends a description as the commit body', async () => {
    write(repo, 'a.ts', 'a\n');
    await invoke('git:stage', { cwd: repo, paths: ['a.ts'] });
    await invoke('git:commit', { cwd: repo, summary: 'Add a', description: 'Why: because.' });
    expect(git(repo, 'log', '-1', '--pretty=%B')).toContain('Why: because.');
  });

  it('fails with git’s message when there is nothing staged', async () => {
    const res = await invoke<{ error?: string }>('git:commit', { cwd: repo, summary: 'empty' });
    expect(res.error).toBeTruthy();
  });

  it('requires a summary', async () => {
    expect(await invoke('git:commit', { cwd: repo })).toMatchObject({ code: 'EINVAL' });
  });
});

describe('git:discardFiles', () => {
  it('reverts a tracked file to HEAD', async () => {
    write(repo, 'README.md', '# changed\n');
    expect(await invoke('git:discardFiles', { cwd: repo, paths: ['README.md'] })).toEqual({
      ok: true,
    });
    expect((await statusOf()).files).toEqual([]);
  });

  it('trashes an untracked file rather than reverting it', async () => {
    write(repo, 'new.ts', 'export {};\n');
    await invoke('git:discardFiles', { cwd: repo, paths: ['new.ts'] });
    expect(trashed).toContain(join(repo, 'new.ts'));
    expect(existsSync(join(repo, 'new.ts'))).toBe(false);
  });

  it('trashes a file inside an untracked folder by its own path', async () => {
    // The discard handlers re-read status themselves. If that read collapsed
    // the folder to `docs/`, the path the list shows would match nothing and
    // the click would silently do nothing.
    write(repo, 'docs/deploy.md', '# deploy\n');
    await invoke('git:discardFiles', { cwd: repo, paths: ['docs/deploy.md'] });
    expect(trashed).toContain(join(repo, 'docs/deploy.md'));
    expect(existsSync(join(repo, 'docs/deploy.md'))).toBe(false);
  });

  it('trashes a staged add and clears its index entry', async () => {
    write(repo, 'new.ts', 'export {};\n');
    git(repo, 'add', '-A');
    await invoke('git:discardFiles', { cwd: repo, paths: ['new.ts'] });
    expect((await statusOf()).files).toEqual([]);
    expect(existsSync(join(repo, 'new.ts'))).toBe(false);
  });

  it('leaves files it was not asked about alone', async () => {
    write(repo, 'README.md', '# changed\n');
    write(repo, 'other.ts', 'keep\n');
    await invoke('git:discardFiles', { cwd: repo, paths: ['README.md'] });
    expect(existsSync(join(repo, 'other.ts'))).toBe(true);
  });
});

describe('git:discardAll', () => {
  it('reverts tracked edits and trashes untracked files', async () => {
    write(repo, 'README.md', '# changed\n');
    write(repo, 'new.ts', 'export {};\n');
    expect(await invoke('git:discardAll', { cwd: repo })).toEqual({ ok: true });
    expect((await statusOf()).files).toEqual([]);
    expect(existsSync(join(repo, 'new.ts'))).toBe(false);
  });

  it('leaves staged work staged', async () => {
    // discardAll drops UNSTAGED changes; a staged edit survives for the commit.
    write(repo, 'README.md', '# staged\n');
    git(repo, 'add', '-A');
    await invoke('git:discardAll', { cwd: repo });
    expect((await statusOf()).files[0]).toMatchObject({ index: 'M' });
  });
});

describe('git:applyPatch', () => {
  const hunk = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1 +1,2 @@',
    ' # production-pipeline',
    '+added by patch',
    '',
  ].join('\n');

  it('stages a hunk without touching the worktree', async () => {
    write(repo, 'README.md', '# production-pipeline\nadded by patch\n');
    expect(await invoke('git:applyPatch', { cwd: repo, patch: hunk, mode: 'stage' })).toEqual({
      ok: true,
    });
    expect((await statusOf()).files[0]).toMatchObject({ index: 'M', worktree: ' ' });
  });

  it('discards a hunk from the worktree', async () => {
    write(repo, 'README.md', '# production-pipeline\nadded by patch\n');
    expect(await invoke('git:applyPatch', { cwd: repo, patch: hunk, mode: 'discard' })).toEqual({
      ok: true,
    });
    expect((await statusOf()).files).toEqual([]);
  });

  it('reports a patch whose context does not match', async () => {
    // Same file, but the context line is not what the index holds - git refuses
    // rather than applying it to the wrong place.
    const stale = hunk.replace(' # production-pipeline', ' # something else entirely');
    const res = await invoke<{ error?: string }>('git:applyPatch', {
      cwd: repo,
      patch: stale,
      mode: 'stage',
    });
    expect(res.error).toBeTruthy();
  });

  it('reports a patch for a file that is not there', async () => {
    const missing = hunk.replaceAll('README.md', 'nope.md');
    const res = await invoke<{ error?: string }>('git:applyPatch', {
      cwd: repo,
      patch: missing,
      mode: 'stage',
    });
    expect(res.error).toBeTruthy();
  });
});

describe('branches', () => {
  it('creates a branch and checks it out', async () => {
    expect(
      await invoke('git:createBranch', { cwd: repo, name: 'feature/tasks', checkout: true }),
    ).toEqual({ ok: true });
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feature/tasks');
  });

  it('creates a branch without leaving the current one', async () => {
    await invoke('git:createBranch', { cwd: repo, name: 'feature/tasks', checkout: false });
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(git(repo, 'branch', '--list', 'feature/tasks')).toContain('feature/tasks');
  });

  it('checks out an existing branch', async () => {
    git(repo, 'branch', 'side');
    expect(await invoke('git:checkout', { cwd: repo, ref: 'side' })).toEqual({ ok: true });
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('side');
  });

  // This handler was the one ref-taking endpoint without the option-shaped
  // guard every sibling applies, and it passed the ref bare (no `--`).
  it('refuses an option-shaped ref instead of passing it to git as a flag', async () => {
    for (const ref of ['-D', '--discard-changes', '--orphan']) {
      expect(await invoke('git:checkout', { cwd: repo, ref })).toEqual({
        error: 'Invalid branch name',
        code: 'EINVAL',
      });
    }
    // Nothing moved: still on the branch we started from.
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  });

  // A branch whose name would otherwise be eaten as a flag value still works,
  // because the ref goes after `--`.
  it('checks out a branch whose name contains a dash', async () => {
    git(repo, 'branch', 'feature-x');
    expect(await invoke('git:checkout', { cwd: repo, ref: 'feature-x' })).toEqual({ ok: true });
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feature-x');
  });

  it('deletes a merged branch', async () => {
    git(repo, 'branch', 'side');
    expect(await invoke('git:deleteBranch', { cwd: repo, name: 'side' })).toEqual({ ok: true });
    expect(git(repo, 'branch', '--list', 'side').trim()).toBe('');
  });

  it('refuses to delete an unmerged branch unless forced', async () => {
    git(repo, 'checkout', '-b', 'side');
    write(repo, 'side.ts', 'side\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'side work');
    git(repo, 'checkout', 'main');

    const refused = await invoke<{ error?: string }>('git:deleteBranch', {
      cwd: repo,
      name: 'side',
    });
    expect(refused.error).toBeTruthy();
    expect(await invoke('git:deleteBranch', { cwd: repo, name: 'side', force: true })).toEqual({
      ok: true,
    });
  });
});

describe('tags', () => {
  const tagType = (name: string): string => git(repo, 'cat-file', '-t', name).trim();

  it('creates a lightweight tag at HEAD when there is no message', async () => {
    expect(await invoke('git:createTag', { cwd: repo, name: 'v1.0.0' })).toEqual({ ok: true });
    // A lightweight tag IS the commit - no tag object in between.
    expect(tagType('v1.0.0')).toBe('commit');
    expect(git(repo, 'rev-parse', 'v1.0.0').trim()).toBe(git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('creates an annotated tag carrying the message', async () => {
    expect(
      await invoke('git:createTag', { cwd: repo, name: 'v1.1.0', message: 'Release 1.1.0' }),
    ).toEqual({ ok: true });
    expect(tagType('v1.1.0')).toBe('tag');
    expect(
      git(repo, 'for-each-ref', '--format=%(contents:subject)', 'refs/tags/v1.1.0').trim(),
    ).toBe('Release 1.1.0');
    expect(git(repo, 'rev-parse', 'v1.1.0^{commit}').trim()).toBe(
      git(repo, 'rev-parse', 'HEAD').trim(),
    );
  });

  it('tags the commit it is pointed at, not HEAD', async () => {
    const first = git(repo, 'rev-parse', 'HEAD').trim();
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    expect(await invoke('git:createTag', { cwd: repo, name: 'v0.9.0', at: first })).toEqual({
      ok: true,
    });
    expect(git(repo, 'rev-parse', 'v0.9.0').trim()).toBe(first);
    // A branch name works as the target too (the dock's branch-row menu).
    git(repo, 'branch', 'side', first);
    expect(await invoke('git:createTag', { cwd: repo, name: 'v0.9.1', at: 'side' })).toEqual({
      ok: true,
    });
    expect(git(repo, 'rev-parse', 'v0.9.1').trim()).toBe(first);
  });

  it('keeps the case of the name', async () => {
    await invoke('git:createTag', { cwd: repo, name: 'v1.0.0-RC1' });
    expect(git(repo, 'tag', '--list').trim()).toBe('v1.0.0-RC1');
  });

  it("surfaces git's refusal of a name that already exists", async () => {
    git(repo, 'tag', 'v1.0.0');
    const res = await invoke<{ error?: string }>('git:createTag', { cwd: repo, name: 'v1.0.0' });
    expect(res.error).toMatch(/already exists/);
  });

  it("surfaces git's refusal of a name it cannot hold", async () => {
    for (const name of ['bad name', 'v1.lock', 'v1..2']) {
      const res = await invoke<{ error?: string }>('git:createTag', { cwd: repo, name });
      expect(res.error).toMatch(/not a valid tag name/);
    }
    expect(git(repo, 'tag', '--list').trim()).toBe('');
  });

  it('refuses an option-shaped name or target before git sees it', async () => {
    expect(await invoke('git:createTag', { cwd: repo, name: '--delete' })).toEqual({
      error: 'Invalid tag name',
      code: 'EINVAL',
    });
    expect(await invoke('git:createTag', { cwd: repo, name: 'v1', at: '--force' })).toEqual({
      error: 'Invalid tag target',
      code: 'EINVAL',
    });
    expect(git(repo, 'tag', '--list').trim()).toBe('');
  });

  it('ignores a message that is not a string', async () => {
    expect(
      await invoke('git:createTag', { cwd: repo, name: 'v1', message: { toString: 'x' } }),
    ).toEqual({ ok: true });
    expect(tagType('v1')).toBe('commit');
  });

  it('refuses an untrusted sender', async () => {
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    expect(await invoke('git:createTag', { cwd: repo, name: 'v1' }, untrusted)).toMatchObject({
      code: 'EACCES',
    });
    expect(git(repo, 'tag', '--list').trim()).toBe('');
  });
});

describe('stash', () => {
  it('stashes and restores the working tree', async () => {
    write(repo, 'README.md', '# changed\n');
    expect(await invoke('git:stashPush', { cwd: repo })).toEqual({ ok: true });
    expect((await statusOf()).files).toEqual([]);

    // Pop reports whether the restore conflicted - this one applied cleanly.
    expect(await invoke('git:stashPop', { cwd: repo })).toEqual({ ok: true, conflicts: false });
    expect((await statusOf()).files[0]).toMatchObject({ path: 'README.md', worktree: 'M' });
  });

  it('reports popping an empty stash', async () => {
    const res = await invoke<{ error?: string }>('git:stashPop', { cwd: repo });
    expect(res.error).toBeTruthy();
  });
});

describe('merge conflicts', () => {
  /** Two branches that both rewrote README.md. */
  const conflicted = (): string => {
    const dir = makeRepo('conflict');
    git(dir, 'checkout', '-b', 'side');
    write(dir, 'README.md', '# from side\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'side edit');
    git(dir, 'checkout', 'main');
    write(dir, 'README.md', '# from main\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'main edit');
    return dir;
  };

  it('reports a conflict from a merge', async () => {
    const dir = conflicted();
    const res = await invoke<{ ok?: boolean; conflicts?: boolean }>('git:merge', {
      cwd: dir,
      branch: 'side',
    });
    expect(res).toMatchObject({ ok: true, conflicts: true });
    expect((await statusOf(dir)).files.some((f) => f.conflicted)).toBe(true);
  });

  it('exposes the three sides of a conflicted file', async () => {
    // The path is repo-relative here (it comes from GitFileStatus.path);
    // git:conflict rejects an absolute one outright.
    const dir = conflicted();
    await invoke('git:merge', { cwd: dir, branch: 'side' });
    const { conflict } = await invoke<{
      conflict: { ours: string | null; theirs: string | null; op: string | null };
    }>('git:conflict', { cwd: dir, path: 'README.md' });
    expect(conflict.ours).toBe('# from main\n');
    expect(conflict.theirs).toBe('# from side\n');
    expect(conflict.op).toBe('merge');
  });

  it('rejects an absolute path for a conflict lookup', async () => {
    const dir = conflicted();
    await invoke('git:merge', { cwd: dir, branch: 'side' });
    expect(await invoke('git:conflict', { cwd: dir, path: join(dir, 'README.md') })).toMatchObject({
      code: 'EINVAL',
    });
  });

  it('resolves a conflicted file and commits the merge', async () => {
    const dir = conflicted();
    await invoke('git:merge', { cwd: dir, branch: 'side' });
    expect(
      await invoke('git:resolve', {
        cwd: dir,
        path: 'README.md',
        content: '# merged by hand\n',
      }),
    ).toEqual({ ok: true });
    expect(await invoke('git:commitMerge', { cwd: dir })).toEqual({ ok: true });
    expect((await statusOf(dir)).files).toEqual([]);
    expect(git(dir, 'log', '-1', '--pretty=%P').trim().split(' ')).toHaveLength(2);
  });

  it('aborts a merge back to the pre-merge state', async () => {
    const dir = conflicted();
    const before = git(dir, 'rev-parse', 'HEAD').trim();
    await invoke('git:merge', { cwd: dir, branch: 'side' });
    expect(await invoke('git:abortMerge', { cwd: dir })).toEqual({ ok: true });
    expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(before);
    expect((await statusOf(dir)).files).toEqual([]);
  });

  it('merges cleanly when the branches do not overlap', async () => {
    const dir = makeRepo('clean-merge');
    git(dir, 'checkout', '-b', 'side');
    write(dir, 'side.ts', 'side\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'side file');
    git(dir, 'checkout', 'main');

    expect(await invoke('git:merge', { cwd: dir, branch: 'side' })).toMatchObject({ ok: true });
    expect(existsSync(join(dir, 'side.ts'))).toBe(true);
  });
});

describe('git:rewordInfo and git:reword', () => {
  it('says HEAD can be reworded as a plain amend', async () => {
    const { info } = await invoke<{ info: { eligible: boolean; isHead: boolean } }>(
      'git:rewordInfo',
      { cwd: repo, sha: git(repo, 'rev-parse', 'HEAD').trim() },
    );
    expect(info).toMatchObject({ eligible: true, isHead: true });
  });

  it('rewords HEAD without changing its tree', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    const tree = git(repo, 'rev-parse', 'HEAD^{tree}').trim();
    // The new sha comes back so the renderer can move its selection onto it.
    const res = await invoke('git:reword', { cwd: repo, sha, subject: 'first, reworded' });
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    expect(head).not.toBe(sha);
    expect(res).toEqual({ ok: true, sha: head });
    expect(git(repo, 'log', '-1', '--pretty=%s').trim()).toBe('first, reworded');
    expect(git(repo, 'rev-parse', 'HEAD^{tree}').trim()).toBe(tree);
  });

  it('rewords an older commit on a linear branch', async () => {
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const older = git(repo, 'rev-parse', 'HEAD~1').trim();

    const res = await invoke<{ ok?: boolean; sha?: string; error?: string }>('git:reword', {
      cwd: repo,
      sha: older,
      subject: 'first, reworded',
    });
    // The returned sha is the REWORDED commit, not the new HEAD above it.
    const rewritten = git(repo, 'rev-parse', 'HEAD~1').trim();
    expect(rewritten).not.toBe(older);
    expect(res).toEqual({ ok: true, sha: rewritten });
    expect(git(repo, 'log', '--pretty=%s').trim().split('\n')).toEqual([
      'second',
      'first, reworded',
    ]);
  });
});

// --- diffs --------------------------------------------------------------------

/** git:diff hands back the raw unified patch; the renderer parses it into
 * hunks (see git-diff.ts). `binary` is a sibling flag, not part of the text. */
type DiffResult = { diff?: string; binary?: boolean; error?: string; code?: string };

const diffOf = async (payload: Record<string, unknown>): Promise<DiffResult> =>
  invoke<DiffResult>('git:diff', { cwd: repo, ...payload });

describe('git:diff', () => {
  it('reads an unstaged edit as a unified patch', async () => {
    write(repo, 'README.md', '# production-pipeline\nsecond line\n');
    const res = await diffOf({ path: 'README.md' });
    expect(res.diff).toContain('+second line');
    expect(res.diff).toContain('--- a/README.md');
    expect(res.binary).toBe(false);
  });

  it('reads the staged and unstaged sides separately', async () => {
    write(repo, 'README.md', '# staged\n');
    git(repo, 'add', '-A');
    write(repo, 'README.md', '# staged then edited again\n');

    expect((await diffOf({ path: 'README.md', staged: true })).diff).toContain('+# staged');
    expect((await diffOf({ path: 'README.md', staged: false })).diff).toContain('edited again');
  });

  it('reads the whole uncommitted change against HEAD', async () => {
    // The session-changes drawer's view: staged + unstaged in one patch.
    write(repo, 'README.md', '# staged\n');
    git(repo, 'add', '-A');
    write(repo, 'README.md', '# staged and then some\n');
    const res = await diffOf({ path: 'README.md', head: true });
    expect(res.diff).toContain('+# staged and then some');
    expect(res.diff).not.toContain('+# staged\n+');
  });

  it('reads an untracked file as an all-new patch', async () => {
    write(repo, 'new.ts', 'export const a = 1;\n');
    const res = await diffOf({ path: 'new.ts', untracked: true });
    expect(res.diff).toContain('+export const a = 1;');
  });

  it('reads one file out of a commit', async () => {
    write(repo, 'a.ts', 'const a = 1;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const res = await diffOf({ path: 'a.ts', sha: git(repo, 'rev-parse', 'HEAD').trim() });
    expect(res.diff).toContain('+const a = 1;');
  });

  it('diffs a file between a commit and its parent', async () => {
    write(repo, 'a.ts', 'const a = 1;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    write(repo, 'a.ts', 'const a = 2;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'third');
    const res = await diffOf({
      path: 'a.ts',
      sha: git(repo, 'rev-parse', 'HEAD').trim(),
      parent: git(repo, 'rev-parse', 'HEAD~1').trim(),
    });
    expect(res.diff).toContain('-const a = 1;');
    expect(res.diff).toContain('+const a = 2;');
  });

  it('flags a binary file instead of handing back its bytes', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    writeFileSync(join(repo, 'logo.png'), png);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'add binary');
    writeFileSync(join(repo, 'logo.png'), Buffer.concat([png, Buffer.from([0x02, 0x03])]));

    const res = await diffOf({ path: 'logo.png' });
    expect(res.binary).toBe(true);
  });

  it('returns an empty patch for an unchanged file', async () => {
    expect((await diffOf({ path: 'README.md' })).diff).toBe('');
  });

  it('requires both a cwd and a path', async () => {
    expect(await invoke('git:diff', { cwd: repo })).toMatchObject({ code: 'EINVAL' });
    expect(await invoke('git:diff', { path: 'README.md' })).toMatchObject({ code: 'EINVAL' });
  });
});

describe('git:showBinary', () => {
  it('returns the bytes of a stored blob', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    writeFileSync(join(repo, 'logo.png'), bytes);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'add binary');

    const res = await invoke<{ bytes?: ArrayBuffer | Uint8Array; error?: string }>(
      'git:showBinary',
      { cwd: repo, spec: 'HEAD:logo.png' },
    );
    expect(res.error).toBeUndefined();
    expect(Buffer.from(res.bytes as Uint8Array).equals(bytes)).toBe(true);
  });

  it('reports a spec that does not resolve', async () => {
    const res = await invoke<{ error?: string }>('git:showBinary', {
      cwd: repo,
      spec: 'HEAD:nope.png',
    });
    expect(res.error).toBeTruthy();
  });
});

describe('git:locate', () => {
  it('finds a ref’s row in the graph walk', async () => {
    write(repo, 'a.ts', 'a\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'second');
    const res = await invoke<{ index: number; sha: string }>('git:locate', {
      cwd: repo,
      target: 'HEAD~1',
    });
    expect(res.index).toBe(1); // newest first, so the parent is row 1
    expect(res.sha).toBe(git(repo, 'rev-parse', 'HEAD~1').trim());
  });

  it('dereferences an annotated tag', async () => {
    git(repo, 'tag', '-a', 'v1.0.0', '-m', 'release');
    const res = await invoke<{ index: number }>('git:locate', { cwd: repo, target: 'v1.0.0' });
    expect(res.index).toBe(0);
  });

  it('reports -1 for something unreachable', async () => {
    const res = await invoke<{ index?: number; error?: string }>('git:locate', {
      cwd: repo,
      target: 'no-such-ref',
    });
    expect(res.index === -1 || Boolean(res.error)).toBe(true);
  });

  it('reports -1 for a commit only reachable from a bookkeeping ref', async () => {
    git(repo, 'checkout', '-b', 'tmp');
    write(repo, 'stale.ts', 'stale\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'pre-rewrite backup');
    const stale = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp');
    git(repo, 'update-ref', 'refs/original/refs/heads/main', stale);
    // The sha itself resolves (the object exists) - it is just outside the graph.
    const res = await invoke<{ index: number; sha: string }>('git:locate', {
      cwd: repo,
      target: stale,
    });
    expect(res).toEqual({ sha: stale, index: -1 });
  });

  it('refuses an option-shaped target', async () => {
    expect(await invoke('git:locate', { cwd: repo, target: '--help' })).toMatchObject({
      code: 'EINVAL',
    });
  });
});

describe('tags on a remote', () => {
  /** A repo wired to a bare "origin" living next door. */
  const withRemote = (): { work: string; bare: string } => {
    const bare = mkdtempSync(join(root, 'bare-'));
    git(bare, 'init', '--bare', '--initial-branch=main');
    const work = makeRepo('clone');
    git(work, 'remote', 'add', 'origin', bare);
    return { work, bare };
  };

  it('lists the tags the remote holds, each pointing at its commit', async () => {
    const { work } = withRemote();
    git(work, 'tag', 'v1.0.0');
    git(work, 'tag', '-a', 'v1.1.0', '-m', 'release');
    git(work, 'push', 'origin', 'refs/tags/v1.0.0', 'refs/tags/v1.1.0');
    git(work, 'tag', 'local-only');
    const head = git(work, 'rev-parse', 'HEAD').trim();

    const res = await invoke<{ tags: { name: string; sha: string }[] }>('git:remoteTags', {
      cwd: work,
    });
    expect(res.tags).toEqual(
      expect.arrayContaining([
        { name: 'v1.0.0', sha: head },
        // Annotated: the commit it points at, not the tag object.
        { name: 'v1.1.0', sha: head },
      ]),
    );
    expect(res.tags.map((t) => t.name)).not.toContain('local-only');
    expect(git(work, 'rev-parse', 'v1.1.0').trim()).not.toBe(head);
  });

  it('prunes branches deleted on the remote without fetching anything new', async () => {
    const { work, bare } = withRemote();
    git(work, 'push', 'origin', 'HEAD:main', 'HEAD:feature/merged');
    git(work, 'fetch', 'origin');
    // Someone pushes to main and deletes the merged branch.
    const other = makeRepo('other');
    git(other, 'remote', 'add', 'origin', bare);
    git(other, 'fetch', 'origin');
    git(other, 'reset', '--hard', 'origin/main');
    git(other, 'commit', '--allow-empty', '-m', 'theirs');
    git(other, 'push', 'origin', 'main', ':feature/merged');
    const before = git(work, 'rev-parse', 'origin/main').trim();

    const res = await invoke<{ pruned?: string[]; error?: string }>('git:pruneRemotes', {
      cwd: work,
    });
    expect(res).toEqual({ pruned: ['origin/feature/merged'] });
    expect(git(work, 'branch', '-r')).not.toContain('feature/merged');
    // Pruning is not a fetch: the remote's new commit stays unfetched.
    expect(git(work, 'rev-parse', 'origin/main').trim()).toBe(before);
  });

  it('still prunes the reachable remotes when one cannot be reached', async () => {
    const { work, bare } = withRemote();
    git(work, 'push', 'origin', 'HEAD:main', 'HEAD:feature/merged');
    git(work, 'fetch', 'origin');
    git(bare, 'branch', '-D', 'feature/merged');
    git(work, 'remote', 'add', 'gone', join(root, 'does-not-exist'));

    const res = await invoke<{ pruned?: string[]; error?: string }>('git:pruneRemotes', {
      cwd: work,
    });
    expect(res.pruned).toEqual(['origin/feature/merged']);
    expect(res.error).toBeTruthy();
  });

  it('reports an unreachable remote as an error, never as "no tags"', async () => {
    const work = makeRepo('lonely');
    git(work, 'remote', 'add', 'origin', join(root, 'does-not-exist'));
    const res = await invoke<{ error?: string; tags?: unknown }>('git:remoteTags', { cwd: work });
    expect(res.error).toBeTruthy();
    expect(res.tags).toBeUndefined();
  });

  it('pushes one tag by its full ref, never a branch of the same name', async () => {
    const { work, bare } = withRemote();
    git(work, 'branch', 'v1.0.0');
    git(work, 'tag', 'v1.0.0');
    expect(await invoke('git:pushTag', { cwd: work, name: 'v1.0.0' })).toEqual({ ok: true });
    expect(git(bare, 'tag', '--list').trim()).toBe('v1.0.0');
    expect(git(bare, 'branch', '--list').trim()).toBe('');
  });

  it('deletes a tag locally or on the remote, each leaving the other side alone', async () => {
    const { work, bare } = withRemote();
    git(work, 'tag', 'v1.0.0');
    git(work, 'push', 'origin', 'refs/tags/v1.0.0');

    expect(await invoke('git:deleteTag', { cwd: work, name: 'v1.0.0', scope: 'remote' })).toEqual({
      ok: true,
    });
    expect(git(bare, 'tag', '--list').trim()).toBe('');
    expect(git(work, 'tag', '--list').trim()).toBe('v1.0.0');

    git(work, 'push', 'origin', 'refs/tags/v1.0.0');
    expect(await invoke('git:deleteTag', { cwd: work, name: 'v1.0.0', scope: 'local' })).toEqual({
      ok: true,
    });
    expect(git(work, 'tag', '--list').trim()).toBe('');
    expect(git(bare, 'tag', '--list').trim()).toBe('v1.0.0');
  });

  it('deletes a branch on the remote, never a tag of the same name, and keeps the local one', async () => {
    const { work, bare } = withRemote();
    git(work, 'branch', 'feature/x');
    git(work, 'tag', 'feature/x');
    git(work, 'push', 'origin', 'refs/heads/feature/x:refs/heads/feature/x', 'refs/tags/feature/x');
    git(work, 'fetch', 'origin');

    expect(
      await invoke('git:deleteRemoteBranch', { cwd: work, remote: 'origin', name: 'feature/x' }),
    ).toEqual({ ok: true });
    expect(git(bare, 'branch', '--list', 'feature/x').trim()).toBe('');
    expect(git(bare, 'tag', '--list').trim()).toBe('feature/x');
    // The push drops the remote-tracking ref too - the REMOTE list needs no fetch.
    expect(git(work, 'branch', '-r', '--list', 'origin/feature/x').trim()).toBe('');
    expect(git(work, 'branch', '--list', 'feature/x').trim()).toContain('feature/x');
  });

  it('refuses an option-shaped branch or remote for a remote branch delete', async () => {
    const { work } = withRemote();
    expect(
      await invoke('git:deleteRemoteBranch', { cwd: work, remote: 'origin', name: '--all' }),
    ).toMatchObject({ code: 'EINVAL' });
    expect(
      await invoke('git:deleteRemoteBranch', { cwd: work, remote: '--mirror', name: 'main' }),
    ).toMatchObject({ code: 'EINVAL' });
  });

  it('refuses option-shaped names and remotes, and an unknown scope', async () => {
    const { work } = withRemote();
    git(work, 'tag', 'v1');
    expect(await invoke('git:pushTag', { cwd: work, name: '--all' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(
      await invoke('git:pushTag', { cwd: work, name: 'v1', remote: '--mirror' }),
    ).toMatchObject({ code: 'EINVAL' });
    expect(
      await invoke('git:deleteTag', { cwd: work, name: 'v1', scope: 'everywhere' }),
    ).toMatchObject({ code: 'EINVAL' });
    expect(await invoke('git:remoteTags', { cwd: work, remote: '-v' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(git(work, 'tag', '--list').trim()).toBe('v1');
  });

  it('refuses an untrusted sender', async () => {
    const { work } = withRemote();
    git(work, 'tag', 'v1');
    const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };
    for (const [channel, payload] of [
      ['git:remoteTags', { cwd: work }],
      ['git:pruneRemotes', { cwd: work }],
      ['git:pushTag', { cwd: work, name: 'v1' }],
      ['git:deleteTag', { cwd: work, name: 'v1', scope: 'local' }],
      ['git:deleteRemoteBranch', { cwd: work, remote: 'origin', name: 'main' }],
    ] as const) {
      expect(await invoke(channel, payload, untrusted)).toMatchObject({ code: 'EACCES' });
    }
    expect(git(work, 'tag', '--list').trim()).toBe('v1');
  });
});

// --- talking to a remote (a local bare repo - no network) ----------------------

describe('remotes', () => {
  /** A repo wired to a bare "origin" living next door. */
  const withRemote = (): { work: string; bare: string } => {
    const bare = mkdtempSync(join(root, 'bare-'));
    git(bare, 'init', '--bare', '--initial-branch=main');
    const work = makeRepo('clone');
    git(work, 'remote', 'add', 'origin', bare);
    return { work, bare };
  };

  it('pushes a branch that has no upstream yet', async () => {
    const { work, bare } = withRemote();
    expect(
      await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' }),
    ).toMatchObject({ ok: true });
    expect(git(bare, 'log', '-1', '--pretty=%s').trim()).toBe('first');
  });

  it('reports ahead/behind against the upstream', async () => {
    const { work } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });

    write(work, 'a.ts', 'a\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'local only');

    const status = await statusOf(work);
    expect(status.upstream).toBe('origin/main');
    expect(status).toMatchObject({ ahead: 1, behind: 0 });
  });

  it('pushes once an upstream exists', async () => {
    const { work, bare } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });
    write(work, 'a.ts', 'a\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'second');

    expect(await invoke('git:push', { cwd: work })).toMatchObject({ ok: true });
    expect(git(bare, 'log', '-1', '--pretty=%s').trim()).toBe('second');
  });

  // The branch was pushed from somewhere else first. git's stderr opens with
  // `To <remote>`, which was all the dock showed - the Push button looked dead.
  it('explains a first push the remote branch rejects as behind', async () => {
    const { work, bare } = withRemote();
    const other = makeRepo('elsewhere');
    git(other, 'remote', 'add', 'origin', bare);
    write(other, 'b.ts', 'b\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'pushed elsewhere');
    git(other, 'push', 'origin', 'HEAD:refs/heads/feature/x');

    write(work, 'a.ts', 'a\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'local only');
    const res = await invoke<{ ok?: boolean; error?: string; code?: string }>(
      'git:pushSetUpstream',
      { cwd: work, remote: 'origin', branch: 'feature/x' },
    );
    expect(res.ok).not.toBe(true);
    expect(res.code).toBe('EREJECTED');
    expect(res.error).toContain('origin/feature/x already has commits');
  });

  it('reports the missing upstream rather than pushing blindly', async () => {
    const { work } = withRemote();
    const res = await invoke<{ ok?: boolean; noUpstream?: boolean; error?: string }>('git:push', {
      cwd: work,
    });
    // The renderer turns this into the "set upstream" banner.
    expect(res.ok).not.toBe(true);
    expect(res.noUpstream ?? Boolean(res.error)).toBeTruthy();
  });

  it('fetches and then reports being behind', async () => {
    const { work, bare } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });

    // Someone else pushes to the bare repo.
    const other = makeRepo('other');
    git(other, 'remote', 'add', 'origin', bare);
    git(other, 'fetch', 'origin');
    git(other, 'reset', '--hard', 'origin/main');
    write(other, 'theirs.ts', 'theirs\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'theirs');
    git(other, 'push', 'origin', 'main');

    expect(await invoke('git:fetch', { cwd: work })).toMatchObject({ ok: true });
    expect(await statusOf(work)).toMatchObject({ ahead: 0, behind: 1 });
  });

  it('pulls the other side’s work into the tree', async () => {
    const { work, bare } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });

    const other = makeRepo('other');
    git(other, 'remote', 'add', 'origin', bare);
    git(other, 'fetch', 'origin');
    git(other, 'reset', '--hard', 'origin/main');
    write(other, 'theirs.ts', 'theirs\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'theirs');
    git(other, 'push', 'origin', 'main');

    expect(await invoke('git:pull', { cwd: work })).toMatchObject({ ok: true });
    expect(existsSync(join(work, 'theirs.ts'))).toBe(true);
  });

  it('drops branches deleted on the remote when pulling', async () => {
    const { work, bare } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });
    git(work, 'push', 'origin', 'HEAD:feature/merged');
    git(work, 'fetch', 'origin');
    expect(git(work, 'branch', '-r')).toContain('origin/feature/merged');

    // The branch is deleted on the remote (a merged merge request).
    git(bare, 'branch', '-D', 'feature/merged');

    expect(await invoke('git:pull', { cwd: work })).toMatchObject({ ok: true });
    const { refs } = await invoke<{
      refs: { remotes: { name: string; branches: string[] }[] };
    }>('git:refs', { cwd: work });
    expect(refs.remotes).toEqual([{ name: 'origin', branches: ['main'] }]);
  });

  it('lists the remote and its branches', async () => {
    const { work } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });
    const { refs } = await invoke<{
      refs: { remotes: { name: string; branches: string[] }[] };
    }>('git:refs', { cwd: work });
    expect(refs.remotes).toEqual([{ name: 'origin', branches: ['main'] }]);
  });

  it('reports per-branch tracking through git:refsTrack', async () => {
    const { work } = withRemote();
    await invoke('git:pushSetUpstream', { cwd: work, remote: 'origin', branch: 'main' });
    write(work, 'a.ts', 'a\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'local only');

    const { track } = await invoke<{
      track: Record<string, { ahead: number; behind: number; gone: boolean }>;
    }>('git:refsTrack', { cwd: work });
    expect(track.main).toEqual({ ahead: 1, behind: 0, gone: false });
  });

  it('reports a push failure instead of throwing', async () => {
    // No remote at all - the handler must surface git's complaint.
    const res = await invoke<{ ok?: boolean; error?: string; noUpstream?: boolean }>('git:push', {
      cwd: repo,
    });
    expect(res.ok).not.toBe(true);
  });
});

// --- history actions: cherry-pick, revert, reset, amend -------------------------

const head = (cwd = repo): string => git(cwd, 'rev-parse', 'HEAD').trim();
const subjects = (cwd = repo, n = 5): string[] =>
  git(cwd, 'log', `-${n}`, '--format=%s').trim().split('\n');

/** A commit on a side branch that main does not contain: `side.ts`. */
const sideCommit = (cwd = repo): string => {
  git(cwd, 'checkout', '-q', '-b', 'side');
  write(cwd, 'side.ts', 'side\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', 'side file');
  const sha = head(cwd);
  git(cwd, 'checkout', '-q', 'main');
  return sha;
};

/** A bare `origin` the repo's main tracks, pushed up to date. */
const withOrigin = (cwd = repo): string => {
  const bare = mkdtempSync(join(root, 'origin-'));
  git(bare, 'init', '--bare', '--initial-branch=main');
  git(cwd, 'remote', 'add', 'origin', bare);
  git(cwd, 'push', '-u', 'origin', 'main');
  return bare;
};

describe('git:status - operation and headPushed', () => {
  it('reports no operation and an unpushed HEAD on a plain local repo', async () => {
    expect(await statusOf()).toMatchObject({ operation: null, headPushed: false });
  });

  it('says HEAD is pushed once its upstream has it, and not after a new commit', async () => {
    withOrigin();
    expect((await statusOf()).headPushed).toBe(true);
    write(repo, 'README.md', '# more\n');
    git(repo, 'commit', '-am', 'local only');
    expect((await statusOf()).headPushed).toBe(false);
  });

  it('names a cherry-pick that stopped on a conflict', async () => {
    git(repo, 'checkout', '-q', '-b', 'side');
    write(repo, 'README.md', '# side\n');
    git(repo, 'commit', '-am', 'side readme');
    const sha = head();
    git(repo, 'checkout', '-q', 'main');
    write(repo, 'README.md', '# main\n');
    git(repo, 'commit', '-am', 'main readme');
    await invoke('git:cherryPick', { cwd: repo, sha });
    expect((await statusOf()).operation).toBe('cherry-pick');
  });
});

describe('git:cherryPick', () => {
  it('applies a commit from another branch as a new commit on HEAD', async () => {
    const sha = sideCommit();
    const before = head();
    expect(await invoke('git:cherryPick', { cwd: repo, sha })).toEqual({
      ok: true,
      conflicts: false,
    });
    expect(git(repo, 'rev-parse', 'HEAD~1').trim()).toBe(before);
    expect(subjects(repo, 1)).toEqual(['side file']);
    expect(existsSync(join(repo, 'side.ts'))).toBe(true);
  });

  it('stops on a conflict and aborts back to the old HEAD', async () => {
    git(repo, 'checkout', '-q', '-b', 'side');
    write(repo, 'README.md', '# side\n');
    git(repo, 'commit', '-am', 'side readme');
    const sha = head();
    git(repo, 'checkout', '-q', 'main');
    write(repo, 'README.md', '# main\n');
    git(repo, 'commit', '-am', 'main readme');
    const before = head();

    expect(await invoke('git:cherryPick', { cwd: repo, sha })).toEqual({
      ok: true,
      conflicts: true,
    });
    const { conflict } = await invoke<{ conflict: { op: string } }>('git:conflict', {
      cwd: repo,
      path: 'README.md',
    });
    expect(conflict.op).toBe('cherry-pick');
    expect(await invoke('git:abortMerge', { cwd: repo })).toEqual({ ok: true });
    expect(head()).toBe(before);
    expect((await statusOf()).operation).toBe(null);
  });

  it('concludes a resolved cherry-pick with a plain commit', async () => {
    git(repo, 'checkout', '-q', '-b', 'side');
    write(repo, 'README.md', '# side\n');
    git(repo, 'commit', '-am', 'side readme');
    const sha = head();
    git(repo, 'checkout', '-q', 'main');
    write(repo, 'README.md', '# main\n');
    git(repo, 'commit', '-am', 'main readme');
    await invoke('git:cherryPick', { cwd: repo, sha });
    await invoke('git:resolve', { cwd: repo, path: 'README.md', content: '# both\n' });
    // The commit panel's Continue is the ordinary commit - git finishes the
    // pick and clears CHERRY_PICK_HEAD.
    expect(await invoke('git:commit', { cwd: repo, summary: 'side readme' })).toEqual({ ok: true });
    expect((await statusOf()).operation).toBe(null);
    expect(subjects(repo, 1)).toEqual(['side readme']);
  });

  it('calls off a pick whose change is already on the branch', async () => {
    const sha = sideCommit();
    git(repo, 'merge', '-q', 'side');
    const before = head();
    const res = await invoke<{ code?: string }>('git:cherryPick', { cwd: repo, sha });
    expect(res.code).toBe('EEMPTY');
    // Nothing is left waiting: no CHERRY_PICK_HEAD, HEAD untouched.
    expect((await statusOf()).operation).toBe(null);
    expect(head()).toBe(before);
  });

  it('takes a merge commit against its first parent', async () => {
    sideCommit();
    git(repo, 'checkout', '-q', '-b', 'target', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const merge = head();
    git(repo, 'checkout', '-q', 'target');
    expect(await invoke('git:cherryPick', { cwd: repo, sha: merge })).toMatchObject({ ok: true });
    expect(existsSync(join(repo, 'side.ts'))).toBe(true);
  });

  it('refuses a ref that is not a sha, and an untrusted sender', async () => {
    expect(await invoke('git:cherryPick', { cwd: repo, sha: '--abort' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(await invoke('git:cherryPick', { cwd: repo, sha: 'main' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(await invoke('git:cherryPick', { cwd: repo, sha: head() }, foreignEvent)).toEqual({
      error: 'Untrusted sender',
      code: 'EACCES',
    });
  });
});

describe('git:revert', () => {
  it('adds a commit that undoes the given one', async () => {
    write(repo, 'extra.ts', 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'add extra');
    const sha = head();
    expect(await invoke('git:revert', { cwd: repo, sha })).toEqual({ ok: true, conflicts: false });
    expect(existsSync(join(repo, 'extra.ts'))).toBe(false);
    expect(subjects(repo, 1)[0]).toBe('Revert "add extra"');
    // The original commit stays in history - revert never rewrites it.
    expect(git(repo, 'rev-parse', 'HEAD~1').trim()).toBe(sha);
  });

  it('stops on a conflict with the revert named, and aborts', async () => {
    write(repo, 'README.md', '# one\n');
    git(repo, 'commit', '-am', 'one');
    const sha = head();
    write(repo, 'README.md', '# two\n');
    git(repo, 'commit', '-am', 'two');
    const before = head();
    expect(await invoke('git:revert', { cwd: repo, sha })).toEqual({ ok: true, conflicts: true });
    expect((await statusOf()).operation).toBe('revert');
    expect(await invoke('git:abortMerge', { cwd: repo })).toEqual({ ok: true });
    expect(head()).toBe(before);
  });
});

describe('git:reset', () => {
  const twoCommits = (): { first: string } => {
    const first = head();
    write(repo, 'README.md', '# second\n');
    git(repo, 'commit', '-am', 'second');
    return { first };
  };

  it('soft keeps the dropped commit staged', async () => {
    const { first } = twoCommits();
    expect(await invoke('git:reset', { cwd: repo, sha: first, mode: 'soft' })).toEqual({
      ok: true,
    });
    expect(head()).toBe(first);
    expect((await statusOf()).files[0]).toMatchObject({ path: 'README.md', index: 'M' });
  });

  it('mixed keeps it in the working tree, unstaged', async () => {
    const { first } = twoCommits();
    await invoke('git:reset', { cwd: repo, sha: first, mode: 'mixed' });
    expect((await statusOf()).files[0]).toMatchObject({ index: ' ', worktree: 'M' });
  });

  it('hard throws the commit and uncommitted edits away', async () => {
    const { first } = twoCommits();
    write(repo, 'README.md', '# uncommitted\n');
    await invoke('git:reset', { cwd: repo, sha: first, mode: 'hard' });
    expect((await statusOf()).files).toEqual([]);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# production-pipeline\n');
  });

  it('refuses a mode outside the three, and an option-shaped sha', async () => {
    const { first } = twoCommits();
    // `--merge` / `--keep` are real reset modes - still not ours to pass.
    for (const mode of ['merge', 'keep', '--hard', undefined]) {
      expect(await invoke('git:reset', { cwd: repo, sha: first, mode })).toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(await invoke('git:reset', { cwd: repo, sha: '--hard', mode: 'hard' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(head()).not.toBe(first);
  });
});

describe('git:commit with amend', () => {
  it('folds the staged files into HEAD and replaces its message', async () => {
    const before = head();
    write(repo, 'later.ts', 'late\n');
    git(repo, 'add', '-A');
    expect(
      await invoke('git:commit', { cwd: repo, summary: 'first, amended', amend: true }),
    ).toEqual({ ok: true });
    expect(head()).not.toBe(before);
    expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
    expect(subjects(repo, 1)).toEqual(['first, amended']);
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n')).toContain(
      'later.ts',
    );
  });

  it('rewrites only the message when nothing is staged', async () => {
    await invoke('git:commit', { cwd: repo, summary: 'renamed', amend: true });
    expect(subjects(repo, 1)).toEqual(['renamed']);
    expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  it('commits normally unless amend is exactly true', async () => {
    write(repo, 'x.ts', 'x\n');
    git(repo, 'add', '-A');
    await invoke('git:commit', { cwd: repo, summary: 'new one', amend: 'yes' });
    expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('2');
  });
});

describe('git:push with force', () => {
  it('reports a rejected push after an amend, then force-pushes with a lease', async () => {
    const bare = withOrigin();
    await invoke('git:commit', { cwd: repo, summary: 'first, amended', amend: true });
    const res = await invoke<{ code?: string }>('git:push', { cwd: repo });
    expect(res.code).toBe('EREJECTED');
    expect(await invoke('git:push', { cwd: repo, force: true })).toEqual({ ok: true });
    expect(git(bare, 'log', '-1', '--format=%s', 'main').trim()).toBe('first, amended');
  });
});

// --- stash and branch actions --------------------------------------------------

describe('stash options and per-stash actions', () => {
  const stashList = (): string[] =>
    git(repo, 'stash', 'list', '--format=%gs').trim().split('\n').filter(Boolean);

  it('names a stash with its message', async () => {
    write(repo, 'README.md', '# changed\n');
    await invoke('git:stashPush', { cwd: repo, message: 'wip: token refresh retry' });
    expect(stashList()[0]).toContain('wip: token refresh retry');
  });

  it('leaves untracked files out when asked', async () => {
    write(repo, 'README.md', '# changed\n');
    write(repo, 'new.ts', 'new\n');
    await invoke('git:stashPush', { cwd: repo, includeUntracked: false });
    const files = (await statusOf()).files;
    expect(files.map((f) => f.path)).toEqual(['new.ts']);
  });

  it('stashes untracked files by default', async () => {
    write(repo, 'new.ts', 'new\n');
    await invoke('git:stashPush', { cwd: repo });
    expect((await statusOf()).files).toEqual([]);
  });

  it('keeps the staged work in place with keepIndex', async () => {
    write(repo, 'README.md', '# staged\n');
    git(repo, 'add', 'README.md');
    await invoke('git:stashPush', { cwd: repo, keepIndex: true });
    expect((await statusOf()).files[0]).toMatchObject({ path: 'README.md', index: 'M' });
  });

  it('applies an older stash and keeps it; pops and drops by index', async () => {
    write(repo, 'README.md', '# one\n');
    await invoke('git:stashPush', { cwd: repo, message: 'one' });
    write(repo, 'README.md', '# two\n');
    await invoke('git:stashPush', { cwd: repo, message: 'two' });
    // stash@{1} is the older one.
    expect(await invoke('git:stashApply', { cwd: repo, index: 1 })).toEqual({
      ok: true,
      conflicts: false,
    });
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# one\n');
    expect(stashList()).toHaveLength(2);

    git(repo, 'checkout', '--', 'README.md');
    expect(await invoke('git:stashPop', { cwd: repo, index: 1 })).toMatchObject({ ok: true });
    expect(stashList()).toHaveLength(1);
    expect(stashList()[0]).toContain('two');

    expect(await invoke('git:stashDrop', { cwd: repo, index: 0 })).toEqual({ ok: true });
    expect(stashList()).toEqual([]);
  });

  it('reports a conflicting apply and keeps the stash', async () => {
    write(repo, 'README.md', '# stashed\n');
    await invoke('git:stashPush', { cwd: repo });
    write(repo, 'README.md', '# committed\n');
    git(repo, 'commit', '-am', 'moved on');
    expect(await invoke('git:stashPop', { cwd: repo, index: 0 })).toEqual({
      ok: true,
      conflicts: true,
    });
    expect(stashList()).toHaveLength(1);
  });

  it('refuses an index that is not a small whole number', async () => {
    for (const index of [-1, 1.5, '0', '--all', null]) {
      expect(await invoke('git:stashDrop', { cwd: repo, index })).toMatchObject({
        code: 'EINVAL',
      });
      expect(await invoke('git:stashApply', { cwd: repo, index })).toMatchObject({
        code: 'EINVAL',
      });
    }
  });
});

describe('git:renameBranch and git:setUpstream', () => {
  it('renames a branch, the checked-out one included', async () => {
    git(repo, 'branch', 'feat');
    expect(await invoke('git:renameBranch', { cwd: repo, from: 'feat', to: 'feat-2' })).toEqual({
      ok: true,
    });
    expect(await invoke('git:renameBranch', { cwd: repo, from: 'main', to: 'trunk' })).toEqual({
      ok: true,
    });
    expect((await statusOf()).branch).toBe('trunk');
    expect(git(repo, 'branch', '--format=%(refname:short)').trim().split('\n').sort()).toEqual([
      'feat-2',
      'trunk',
    ]);
  });

  it("surfaces git's refusal of a name that is taken", async () => {
    git(repo, 'branch', 'feat');
    const res = await invoke<{ error?: string }>('git:renameBranch', {
      cwd: repo,
      from: 'feat',
      to: 'main',
    });
    expect(res.error).toMatch(/already exists/);
  });

  it('refuses option-shaped names before git sees them', async () => {
    for (const [from, to] of [
      ['-M', 'x'],
      ['main', '--force'],
      ['main', 'has space'],
      ['', 'x'],
    ]) {
      expect(await invoke('git:renameBranch', { cwd: repo, from, to })).toMatchObject({
        code: 'EINVAL',
      });
    }
  });

  it('sets and unsets the upstream', async () => {
    withOrigin();
    git(repo, 'branch', 'feat');
    expect(
      await invoke('git:setUpstream', { cwd: repo, branch: 'feat', upstream: 'origin/main' }),
    ).toEqual({ ok: true });
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'feat@{upstream}').trim()).toBe('origin/main');
    expect(await invoke('git:setUpstream', { cwd: repo, branch: 'feat', upstream: null })).toEqual({
      ok: true,
    });
    // `config --get` exits 1 for a key that is gone.
    expect(() => git(repo, 'config', '--get', 'branch.feat.remote')).toThrow();
  });

  it('refuses an option-shaped upstream and a missing one', async () => {
    for (const upstream of ['--track', undefined, '']) {
      expect(
        await invoke('git:setUpstream', { cwd: repo, branch: 'main', upstream }),
      ).toMatchObject({ code: 'EINVAL' });
    }
  });
});

describe('git:commitMessage', () => {
  it('splits a message into subject and body', async () => {
    write(repo, 'x.ts', 'x\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'Add x', '-m', 'Why: because.\n\nSecond paragraph.');
    expect(await invoke('git:commitMessage', { cwd: repo, sha: head() })).toEqual({
      subject: 'Add x',
      body: 'Why: because.\n\nSecond paragraph.',
    });
  });

  it('answers an empty body for a one-line message, and refuses a non-sha', async () => {
    expect(await invoke('git:commitMessage', { cwd: repo, sha: head() })).toEqual({
      subject: 'first',
      body: '',
    });
    expect(await invoke('git:commitMessage', { cwd: repo, sha: 'HEAD' })).toMatchObject({
      code: 'EINVAL',
    });
  });
});

describe('git:containsCommit', () => {
  it('says whether HEAD contains a commit', async () => {
    const first = head();
    const side = sideCommit();
    expect(await invoke('git:containsCommit', { cwd: repo, sha: first })).toEqual({
      contained: true,
    });
    expect(await invoke('git:containsCommit', { cwd: repo, sha: side })).toEqual({
      contained: false,
    });
  });

  it('refuses a ref that is not a sha and an untrusted sender', async () => {
    expect(await invoke('git:containsCommit', { cwd: repo, sha: 'HEAD' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(
      await invoke('git:containsCommit', { cwd: repo, sha: head() }, foreignEvent),
    ).toMatchObject({ code: 'EACCES' });
  });
});

describe('git:mergeBase', () => {
  it("answers the head's tip and where it left the base - the MR's own diff", async () => {
    const fork = head();
    const side = sideCommit();
    // main moves on after side branched: the base is still the fork point.
    write(repo, 'README.md', '# later\n');
    git(repo, 'commit', '-am', 'main moves on');
    expect(await invoke('git:mergeBase', { cwd: repo, base: 'main', head: 'side' })).toEqual({
      head: side,
      base: fork,
    });
    const { files } = await invoke<{ files: { path: string }[] }>('git:commitFiles', {
      cwd: repo,
      sha: side,
      parent: fork,
    });
    // Only the branch's own change - not main's later edit.
    expect(files.map((f) => f.path)).toEqual(['side.ts']);
  });

  it('says which ref this clone has not seen', async () => {
    const r = await invoke<{ code?: string; error?: string }>('git:mergeBase', {
      cwd: repo,
      base: 'main',
      head: 'origin/nope',
    });
    expect(r).toMatchObject({ code: 'ENOREF' });
    expect(r.error).toContain('origin/nope');
    expect(
      await invoke('git:mergeBase', { cwd: repo, base: 'origin/nope', head: 'main' }),
    ).toMatchObject({ code: 'ENOREF' });
  });

  it('refuses option-shaped refs and an untrusted sender', async () => {
    for (const [base, head] of [
      ['--all', 'main'],
      ['main', '-x'],
      ['main', 'a b'],
      ['main', ''],
    ]) {
      expect(await invoke('git:mergeBase', { cwd: repo, base, head })).toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(
      await invoke('git:mergeBase', { cwd: repo, base: 'main', head: 'main' }, foreignEvent),
    ).toMatchObject({ code: 'EACCES' });
  });
});
