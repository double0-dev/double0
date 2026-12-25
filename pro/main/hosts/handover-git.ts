/**
 * The git half of a session handover:
 * what each side of a move is, the WIP commit and push on the source,
 * and the fetch + worktree on the target. Pure over an injected `run` - main
 * passes git.ts's `runGit`, which runs on the machine the folder lives on
 * (host-runtime.ts) with git.ts's env rules; the test passes a real git over
 * throwaway repos.
 *
 * Nothing here ever discards work: the target's branch only fast-forwards,
 * a branch checked out in another worktree there is refused (its folder may
 * hold changes of its own), and the commit is skipped on a clean tree.
 */

export type GitRunResult = { code: number; stdout: string; stderr: string };
export type GitRun = (cwd: string, args: string[]) => Promise<GitRunResult>;

export type HandoverError = {
  error: string;
  /**
   * ENOTREPO, EBRANCH (bad name / not on it), ECOMMIT, EPUSH, EFETCH,
   * ECHECKEDOUT (the branch has a worktree on the target), EDIVERGED (the
   * target's branch has commits the source's does not), EWORKTREE.
   */
  code: string;
  /** git's own stderr for a push / fetch - main words auth failures by host. */
  stderr?: string;
};

export type SideFacts = {
  repoRoot: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  dirty: boolean;
  /** Null when the repo has no `origin`. */
  originUrl: string | null;
  /** Null on an unborn branch. */
  head: string | null;
  /**
   * origin's default branch (`refs/remotes/origin/HEAD`), else `main` /
   * `master` when origin has one of those; null when unknown. A handover
   * never commits to it or pushes it.
   */
  defaultBranch: string | null;
};

export function isHandoverError(v: unknown): v is HandoverError {
  return !!v && typeof v === 'object' && typeof (v as HandoverError).error === 'string';
}

/**
 * A branch name this module will put on a git command line: no leading `-`
 * (it would read as an option), no whitespace or control characters, none of
 * the characters git refuses in a ref, no `..`.
 */
export function isSafeBranchName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 250 &&
    !name.startsWith('-') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.lock') &&
    !name.includes('..') &&
    !name.includes('@{') &&
    // eslint-disable-next-line no-control-regex
    !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(name)
  );
}

/**
 * The commit message a handover leaves on the session branch.
 * It is pushed to origin - shared history - so it names only the labels
 * the user gave their hosts, never this computer's own name: null = this
 * computer. `to build-box` from here, `from build-box` back here, `from a to b`
 * between two hosts.
 */
export function handoverCommitMessage(fromHost: string | null, toHost: string | null): string {
  const label = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const from = fromHost ? label(fromHost) : '';
  const to = toHost ? label(toHost) : '';
  if (from && to) return `WIP: handover from ${from} to ${to}`;
  if (to) return `WIP: handover to ${to}`;
  if (from) return `WIP: handover from ${from}`;
  return 'WIP: handover';
}

const firstLine = (s: string): string =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-1)[0] ?? '';

function failed(
  r: GitRunResult,
  code: string,
  fallback: string,
  withStderr = false,
): HandoverError {
  const message = (firstLine(r.stderr) || firstLine(r.stdout) || fallback).replace(/^fatal: /, '');
  return { error: message.slice(0, 300), code, ...(withStderr ? { stderr: r.stderr } : {}) };
}

/** What one side of a move is: its repo, branch, whether the tree is dirty, its origin. */
export async function inspectSide(run: GitRun, path: string): Promise<SideFacts | HandoverError> {
  const top = await run(path, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return failed(top, 'ENOTREPO', 'Not a git repository');
  const repoRoot = top.stdout.trim();
  const [branch, status, origin, head] = await Promise.all([
    run(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    run(path, ['status', '--porcelain', '--untracked-files=all']),
    run(path, ['remote', 'get-url', 'origin']),
    run(path, ['rev-parse', '--verify', '--quiet', 'HEAD']),
  ]);
  if (status.code !== 0) return failed(status, 'ENOTREPO', 'Could not read the status');
  return {
    repoRoot,
    branch: branch.code === 0 ? branch.stdout.trim() || null : null,
    dirty: status.stdout.trim().length > 0,
    originUrl: origin.code === 0 ? origin.stdout.trim() || null : null,
    head: head.code === 0 ? head.stdout.trim() || null : null,
    defaultBranch: await defaultBranchOf(run, path),
  };
}

/** origin's default branch as this clone knows it (no network), or null. */
export async function defaultBranchOf(run: GitRun, path: string): Promise<string | null> {
  const sym = await run(path, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const named = sym.code === 0 ? sym.stdout.trim().replace(/^origin\//, '') : '';
  if (named) return named;
  for (const guess of ['main', 'master']) {
    const r = await run(path, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${guess}`]);
    if (r.code === 0) return guess;
  }
  return null;
}

/**
 * The folder of the worktree that has `branch` checked out in the repo at
 * `repoRoot`, or null - read before anything is committed or pushed, so a
 * move the target would refuse stops while nothing changed (review,
 * 2026-10-31).
 */
export async function branchCheckedOutAt(
  run: GitRun,
  repoRoot: string,
  branch: string,
): Promise<string | null | HandoverError> {
  if (!isSafeBranchName(branch)) return { error: 'Invalid branch name', code: 'EBRANCH' };
  const list = await run(repoRoot, ['worktree', 'list', '--porcelain']);
  if (list.code !== 0) return failed(list, 'EWORKTREE', 'Could not list the worktrees');
  return parseWorktreeBranches(list.stdout).find((w) => w.branch === branch)?.path ?? null;
}

export type CommitPushResult = {
  /** A WIP commit was made (the tree was dirty). */
  committed: boolean;
  pushed: true;
  /** Nothing left uncommitted after the commit (a nested repo's changes may stay). */
  clean: boolean;
  head: string;
};

/**
 * Step 1 + 2 on the source: commit everything as `message`
 * (`handoverCommitMessage`) when the tree is dirty, then push the branch to origin - with
 * `--set-upstream` when it has none. The folder must be ON `branch`: pushing
 * HEAD from another branch would publish the wrong commits under its name.
 */
export async function commitAndPush(
  run: GitRun,
  cwd: string,
  branch: string,
  message: string,
): Promise<CommitPushResult | HandoverError> {
  if (!isSafeBranchName(branch)) return { error: 'Invalid branch name', code: 'EBRANCH' };
  const current = await run(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (current.code !== 0 || current.stdout.trim() !== branch) {
    return { error: `The session folder is not on ${branch}`, code: 'EBRANCH' };
  }
  // Never a WIP commit on - or a push of - the project's main line, whatever
  // the renderer checked (review, 2026-10-31).
  const mainLine = await defaultBranchOf(run, cwd);
  if (mainLine && mainLine === branch) {
    return {
      error: `${branch} is the repository's default branch - only a session's own branch moves`,
      code: 'EBRANCH',
    };
  }
  const status = await run(cwd, ['status', '--porcelain', '--untracked-files=all']);
  if (status.code !== 0) return failed(status, 'ECOMMIT', 'Could not read the status');
  let committed = false;
  if (status.stdout.trim()) {
    const add = await run(cwd, ['add', '-A']);
    if (add.code !== 0) return failed(add, 'ECOMMIT', 'Could not stage the changes');
    const commit = await run(cwd, ['commit', '--no-verify', '-m', message]);
    if (commit.code !== 0) return failed(commit, 'ECOMMIT', 'Could not commit the changes');
    committed = true;
  }
  const upstream = await run(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const push = await run(cwd, [
    'push',
    ...(upstream.code === 0 ? [] : ['--set-upstream']),
    'origin',
    `HEAD:refs/heads/${branch}`,
  ]);
  if (push.code !== 0) return failed(push, 'EPUSH', 'Could not push', true);
  const after = await run(cwd, ['status', '--porcelain', '--untracked-files=all']);
  const head = await run(cwd, ['rev-parse', 'HEAD']);
  return {
    committed,
    pushed: true,
    clean: after.code === 0 && after.stdout.trim().length === 0,
    head: head.stdout.trim(),
  };
}

/** `git worktree list --porcelain` → each worktree's folder and branch (null = detached / bare). */
export function parseWorktreeBranches(out: string): { path: string; branch: string | null }[] {
  const list: { path: string; branch: string | null }[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    let path: string | null = null;
    let branch: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      else if (line.startsWith('branch refs/heads/'))
        branch = line.slice('branch refs/heads/'.length);
    }
    if (path) list.push({ path, branch });
  }
  return list;
}

export type PrepareTargetResult = { worktreePath: string; head: string };

/**
 * Step 3 on the target: fetch the branch, make the local branch match it
 * (create it tracking origin, or fast-forward an existing one), then add a
 * worktree on it at `worktreePath`. Refused: the branch checked out in a
 * worktree there already (`ECHECKEDOUT`, naming the folder), a local branch
 * with commits the source's does not have (`EDIVERGED`). `ensureIgnored`
 * puts `.worktree/` in the repo's .gitignore, as git:worktreeAdd does.
 */
export async function prepareTarget(
  run: GitRun,
  repoRoot: string,
  branch: string,
  worktreePath: string,
  opts: { targetLabel: string; ensureIgnored?: (repoRoot: string) => Promise<void> },
): Promise<PrepareTargetResult | HandoverError> {
  if (!isSafeBranchName(branch)) return { error: 'Invalid branch name', code: 'EBRANCH' };
  const remoteRef = `refs/remotes/origin/${branch}`;
  const fetch = await run(repoRoot, ['fetch', 'origin', `+refs/heads/${branch}:${remoteRef}`]);
  if (fetch.code !== 0) return failed(fetch, 'EFETCH', 'Could not fetch', true);
  const list = await run(repoRoot, ['worktree', 'list', '--porcelain']);
  if (list.code !== 0) return failed(list, 'EWORKTREE', 'Could not list the worktrees');
  const holder = parseWorktreeBranches(list.stdout).find((w) => w.branch === branch);
  if (holder) {
    return {
      error: `${branch} is checked out in ${holder.path} on ${opts.targetLabel} - remove that worktree or switch it to another branch first.`,
      code: 'ECHECKEDOUT',
    };
  }
  const local = await run(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (local.code === 0) {
    const ff = await run(repoRoot, [
      'merge-base',
      '--is-ancestor',
      `refs/heads/${branch}`,
      remoteRef,
    ]);
    if (ff.code !== 0) {
      return {
        error: `${branch} on ${opts.targetLabel} has commits the handover would drop - merge or push them first.`,
        code: 'EDIVERGED',
      };
    }
    const move = await run(repoRoot, ['branch', '--force', '--track', branch, remoteRef]);
    if (move.code !== 0) return failed(move, 'EWORKTREE', 'Could not update the branch');
  } else {
    const create = await run(repoRoot, ['branch', '--track', branch, remoteRef]);
    if (create.code !== 0) return failed(create, 'EWORKTREE', 'Could not create the branch');
  }
  const add = await run(repoRoot, ['worktree', 'add', worktreePath, branch]);
  if (add.code !== 0) return failed(add, 'EWORKTREE', 'Could not create the worktree');
  await opts.ensureIgnored?.(repoRoot).catch(() => undefined);
  const head = await run(worktreePath, ['rev-parse', 'HEAD']);
  return { worktreePath, head: head.stdout.trim() };
}
