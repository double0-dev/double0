import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  branchCheckedOutAt,
  commitAndPush,
  handoverCommitMessage,
  inspectSide,
  isHandoverError,
  isSafeBranchName,
  parseWorktreeBranches,
  prepareTarget,
  type GitRun,
} from './handover-git';

// A real git over throwaway repos: a bare `acme` origin, a "laptop" clone and
// a "server" clone - the two sides of a move.
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Emma Wilson',
  GIT_AUTHOR_EMAIL: 'emmaw@example.com',
  GIT_COMMITTER_NAME: 'Emma Wilson',
  GIT_COMMITTER_EMAIL: 'emmaw@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

const run: GitRun = (cwd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], { cwd, env: ENV });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

let root: string;
let origin: string;
let laptop: string;
let server: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'd0-handover-')));
  origin = join(root, 'acme.git');
  laptop = join(root, 'laptop', 'acme');
  server = join(root, 'server', 'acme');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, laptop);
  git(laptop, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(laptop, 'README.md'), 'acme\n');
  git(laptop, 'add', '-A');
  git(laptop, 'commit', '-m', 'init');
  git(laptop, 'push', 'origin', 'main');
  git(root, 'clone', origin, server);
  git(laptop, 'switch', '-c', 'login-fix');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const ok = <T>(v: T): Exclude<T, { code: string; error: string }> => {
  if (isHandoverError(v)) throw new Error(`unexpected ${v.code}: ${v.error}`);
  return v as Exclude<T, { code: string; error: string }>;
};

describe('isSafeBranchName', () => {
  it('refuses option-shaped, spaced and ref-illegal names', () => {
    expect(isSafeBranchName('login-fix')).toBe(true);
    expect(isSafeBranchName('emma/login-fix')).toBe(true);
    for (const bad of ['', '-f', '--force', 'a b', 'a..b', 'a~1', 'a:b', 'x.lock', 'a\nb', 7]) {
      expect(isSafeBranchName(bad)).toBe(false);
    }
  });
});

describe('inspectSide', () => {
  it('reads the repo, branch, dirt and origin', async () => {
    writeFileSync(join(laptop, 'auth.ts'), 'x\n');
    const facts = ok(await inspectSide(run, laptop));
    expect(facts).toMatchObject({
      repoRoot: laptop,
      branch: 'login-fix',
      dirty: true,
      originUrl: origin,
    });
    expect(facts.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('says detached, clean and no origin', async () => {
    git(laptop, 'switch', '--detach');
    git(laptop, 'remote', 'remove', 'origin');
    expect(ok(await inspectSide(run, laptop))).toMatchObject({
      branch: null,
      dirty: false,
      originUrl: null,
    });
  });

  it('refuses a folder in no repo', async () => {
    const r = await inspectSide(run, root);
    expect(r).toMatchObject({ code: 'ENOTREPO' });
  });
});

describe('handoverCommitMessage', () => {
  /**
   * The commit is pushed to origin: it names only the labels the user gave
   * their hosts. It once said `from <this computer's OS host name>`, which put
   * the laptop's name into shared history (e2e, 2026-10-31).
   */
  it("names only the hosts' labels, never this computer", () => {
    expect(handoverCommitMessage(null, 'build-box')).toBe('WIP: handover to build-box');
    expect(handoverCommitMessage('build-box', null)).toBe('WIP: handover from build-box');
    expect(handoverCommitMessage('build-box', 'gpu-box')).toBe(
      'WIP: handover from build-box to gpu-box',
    );
    expect(handoverCommitMessage(null, null)).toBe('WIP: handover');
    // A label is one line on the subject.
    expect(handoverCommitMessage(null, ' build\nbox ')).toBe('WIP: handover to build box');
  });
});

describe('commitAndPush', () => {
  it('commits a dirty tree as a WIP commit and publishes the branch with an upstream', async () => {
    writeFileSync(join(laptop, 'auth.ts'), 'fixed\n');
    const message = handoverCommitMessage(null, 'build-box');
    const r = ok(await commitAndPush(run, laptop, 'login-fix', message));
    expect(r).toMatchObject({ committed: true, pushed: true, clean: true });
    expect(git(laptop, 'log', '-1', '--format=%s')).toBe('WIP: handover to build-box');
    expect(git(origin, 'rev-parse', 'refs/heads/login-fix')).toBe(r.head);
    expect(git(laptop, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/login-fix');
  });

  it('makes no commit on a clean tree and still pushes', async () => {
    writeFileSync(join(laptop, 'auth.ts'), 'fixed\n');
    git(laptop, 'add', '-A');
    git(laptop, 'commit', '-m', 'Fix the login bug');
    const r = ok(await commitAndPush(run, laptop, 'login-fix', 'WIP: handover to build-box'));
    expect(r.committed).toBe(false);
    expect(git(laptop, 'log', '-1', '--format=%s')).toBe('Fix the login bug');
    expect(git(origin, 'rev-parse', 'refs/heads/login-fix')).toBe(r.head);
  });

  it('refuses a folder that is not on the branch it was asked to push', async () => {
    git(laptop, 'switch', 'main');
    expect(await commitAndPush(run, laptop, 'login-fix', 'x')).toMatchObject({
      code: 'EBRANCH',
    });
    // Nothing published under the session's name.
    expect(() => git(origin, 'rev-parse', '--verify', 'refs/heads/login-fix')).toThrow();
  });

  it("never commits on or pushes origin's default branch", async () => {
    git(laptop, 'switch', 'main');
    writeFileSync(join(laptop, 'auth.ts'), 'x\n');
    const before = git(laptop, 'rev-parse', 'HEAD');
    const r = await commitAndPush(run, laptop, 'main', 'WIP: handover to build-box');
    expect(r).toMatchObject({ code: 'EBRANCH', error: expect.stringContaining('default branch') });
    // Nothing committed, nothing pushed.
    expect(git(laptop, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(laptop, 'status', '--porcelain')).toContain('auth.ts');
    expect(ok(await inspectSide(run, laptop)).defaultBranch).toBe('main');
  });

  it('refuses an option-shaped branch before running anything', async () => {
    expect(await commitAndPush(run, laptop, '--delete', 'x')).toMatchObject({ code: 'EBRANCH' });
  });

  it('reports a refused push with git output for the host wording', async () => {
    git(laptop, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    const r = await commitAndPush(run, laptop, 'login-fix', 'x');
    expect(r).toMatchObject({ code: 'EPUSH' });
    expect((r as { stderr?: string }).stderr).toBeTruthy();
  });
});

describe('prepareTarget', () => {
  const wt = () => join(server, '.worktree', 'login-fix');
  const opts = { targetLabel: 'build-box' };

  beforeEach(async () => {
    writeFileSync(join(laptop, 'auth.ts'), 'fixed\n');
    ok(await commitAndPush(run, laptop, 'login-fix', 'WIP: handover to build-box'));
  });

  it('fetches the branch, creates it tracking origin and adds the worktree', async () => {
    const ignored: string[] = [];
    const r = ok(
      await prepareTarget(run, server, 'login-fix', wt(), {
        ...opts,
        ensureIgnored: async (repo) => void ignored.push(repo),
      }),
    );
    expect(r.worktreePath).toBe(wt());
    expect(readFileSync(join(wt(), 'auth.ts'), 'utf8')).toBe('fixed\n');
    expect(git(wt(), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('login-fix');
    expect(git(wt(), 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/login-fix');
    expect(r.head).toBe(git(laptop, 'rev-parse', 'HEAD'));
    expect(ignored).toEqual([server]);
  });

  it('fast-forwards a local branch left by an earlier move', async () => {
    // The server had the branch from a previous handover, one commit behind.
    git(server, 'fetch', 'origin', 'login-fix:login-fix');
    writeFileSync(join(laptop, 'auth.ts'), 'fixed again\n');
    ok(await commitAndPush(run, laptop, 'login-fix', 'WIP: handover to build-box'));
    ok(await prepareTarget(run, server, 'login-fix', wt(), opts));
    expect(readFileSync(join(wt(), 'auth.ts'), 'utf8')).toBe('fixed again\n');
  });

  it('refuses a local branch with commits the move would drop', async () => {
    git(server, 'fetch', 'origin', 'login-fix:login-fix');
    git(server, 'switch', 'login-fix');
    writeFileSync(join(server, 'server-only.ts'), 'x\n');
    git(server, 'add', '-A');
    git(server, 'commit', '-m', 'Server-only work');
    git(server, 'switch', 'main');
    const before = git(server, 'rev-parse', 'refs/heads/login-fix');
    const r = await prepareTarget(run, server, 'login-fix', wt(), opts);
    expect(r).toMatchObject({ code: 'EDIVERGED' });
    expect((r as { error: string }).error).toContain('build-box');
    // The server's commit is still there, and no worktree was made.
    expect(git(server, 'rev-parse', 'refs/heads/login-fix')).toBe(before);
    expect(existsSync(wt())).toBe(false);
  });

  it('refuses a branch already checked out in a worktree there, naming the folder', async () => {
    const other = join(root, 'server', 'elsewhere');
    git(server, 'fetch', 'origin', 'login-fix:login-fix');
    git(server, 'worktree', 'add', other, 'login-fix');
    const r = await prepareTarget(run, server, 'login-fix', wt(), opts);
    expect(r).toMatchObject({ code: 'ECHECKEDOUT' });
    expect((r as { error: string }).error).toContain(other);
  });

  it('reports a branch origin does not have as a fetch failure', async () => {
    expect(await prepareTarget(run, server, 'never-pushed', wt(), opts)).toMatchObject({
      code: 'EFETCH',
    });
  });

  it('refuses an option-shaped branch', async () => {
    expect(await prepareTarget(run, server, '-b', wt(), opts)).toMatchObject({ code: 'EBRANCH' });
  });
});

describe('branchCheckedOutAt (asked before anything is pushed)', () => {
  it('names the worktree holding the branch, and null when none does', async () => {
    git(server, 'branch', 'login-fix');
    const wt = join(server, '.worktree', 'login-fix');
    git(server, 'worktree', 'add', wt, 'login-fix');
    expect(await branchCheckedOutAt(run, server, 'login-fix')).toBe(realpathSync(wt));
    expect(await branchCheckedOutAt(run, server, 'other')).toBeNull();
    expect(await branchCheckedOutAt(run, server, '--x')).toMatchObject({ code: 'EBRANCH' });
  });
});

describe('parseWorktreeBranches', () => {
  it('reads folders and branches, detached as null', () => {
    const out = [
      'worktree /home/emmaw/acme',
      'HEAD abc',
      'branch refs/heads/main',
      '',
      'worktree /home/emmaw/acme/.worktree/x',
      'HEAD def',
      'detached',
      '',
    ].join('\n');
    expect(parseWorktreeBranches(out)).toEqual([
      { path: '/home/emmaw/acme', branch: 'main' },
      { path: '/home/emmaw/acme/.worktree/x', branch: null },
    ]);
  });
});
