import { ipcRenderer } from 'electron';
import type {
  GitCommitFile,
  GitConflict,
  GitLog,
  GitResetMode,
  GitRewordInfo,
} from '../../src/main/git-types';

/**
 * The git client's half of `window.api.git`:
 * history, diffs, staging, commit, merge, stash, branches, tags,
 * fetch / pull / push - the channels pro/main/git/git-client.ts answers.
 * Core's preload spreads it into its own `git` bridge (sessions, worktrees,
 * the status the explorer reads).
 */
export const gitClientBridge = {
  /** Per-file ±line counts of the uncommitted work (worktree vs HEAD, staged
   * included) - the session-changes drawer's rows. Binary files count null;
   * untracked files aren't listed. */
  numstat: (
    cwd: string,
  ): Promise<{
    entries?: { path: string; add: number | null; del: number | null }[];
    error?: string;
    code?: string;
  }> => ipcRenderer.invoke('git:numstat', { cwd }),
  /** Per-branch ahead/behind/gone vs upstream - the deferred companion to
   * `refs` (each branch's tracking info costs git a graph walk). */
  refsTrack: (
    cwd: string,
  ): Promise<{
    track?: Record<string, { ahead: number; behind: number; gone: boolean }>;
    error?: string;
    code?: string;
  }> => ipcRenderer.invoke('git:refsTrack', { cwd }),
  /** Commit history - all branches, or just the history reachable from `ref`. */
  log: (
    cwd: string,
    opts?: { limit?: number; ref?: string | null },
  ): Promise<{ log?: GitLog; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:log', { cwd, limit: opts?.limit, ref: opts?.ref ?? undefined }),
  /** Total commits reachable in the log's scope - split from `log` (counting
   * walks the whole history; main caches it behind a ref-tip fingerprint). */
  logTotal: (
    cwd: string,
    opts?: { ref?: string | null },
  ): Promise<{ total?: number; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:logTotal', { cwd, ref: opts?.ref ?? undefined }),
  /** Resolve a ref/tag to its commit sha and that commit's row index in the
   * log's ordering (-1 = not reachable in the scope). */
  locate: (
    cwd: string,
    target: string,
    opts?: { ref?: string | null },
  ): Promise<{ sha?: string; index?: number; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:locate', { cwd, target, ref: opts?.ref ?? undefined }),
  /** Raw unified diff text for one file (parsed renderer-side): the working
   * tree / index by default, or one commit's change when `sha` is given. */
  diff: (
    cwd: string,
    path: string,
    opts?: {
      staged?: boolean;
      untracked?: boolean;
      head?: boolean;
      sha?: string;
      parent?: string | null;
    },
  ): Promise<{ diff?: string; binary?: boolean; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:diff', { cwd, path, ...opts, parent: opts?.parent ?? undefined }),
  /** Raw bytes of one git blob (`git show <rev>:<path>`) for the Changes image
   * preview. `spec` is a full rev:path object name (e.g. `HEAD:a.png`,
   * `:0:a.png`, `<sha>:a.png`); a missing object resolves `code: 'ENOENT'`. */
  showBinary: (
    cwd: string,
    spec: string,
  ): Promise<{ bytes?: Uint8Array; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:showBinary', { cwd, spec }),
  /** The three index stages (:1 base / :2 ours / :3 theirs) + side labels of
   * one unmerged file - the merge-conflict view's input. */
  conflict: (
    cwd: string,
    path: string,
  ): Promise<{ conflict?: GitConflict; binary?: boolean; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:conflict', { cwd, path }),
  /** Merge a branch into the current one, stopping before the commit
   * (--no-ff --no-commit). `conflicts` = unmerged paths left for resolution;
   * `upToDate` = nothing to merge; `message` = git's prepared MERGE_MSG. */
  merge: (
    cwd: string,
    branch: string,
  ): Promise<{
    ok?: true;
    conflicts?: boolean;
    upToDate?: boolean;
    message?: string | null;
    error?: string;
    code?: string;
  }> => ipcRenderer.invoke('git:merge', { cwd, branch }),
  /** Conclude a pending merge with git's prepared message (--no-edit). */
  commitMerge: (cwd: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:commitMerge', { cwd }),
  /** Call off the paused merge/rebase/cherry-pick (`git <op> --abort`). */
  abortMerge: (cwd: string): Promise<{ ok?: true; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:abortMerge', { cwd }),
  /** Write a resolved merge to the worktree file and stage it (which ends
   * the file's conflict state). */
  resolve: (cwd: string, path: string, content: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:resolve', { cwd, path, content }),
  /** Files touched by one commit (vs its first parent). */
  commitFiles: (
    cwd: string,
    sha: string,
    parent?: string | null,
  ): Promise<{ files?: GitCommitFile[]; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:commitFiles', { cwd, sha, parent: parent ?? undefined }),
  stage: (cwd: string, paths: string[]): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:stage', { cwd, paths }),
  unstage: (cwd: string, paths: string[]): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:unstage', { cwd, paths }),
  /** Discard every unstaged change (tracked → restore; untracked → OS trash). */
  discardAll: (cwd: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:discardAll', { cwd }),
  /** Discard changes to specific files (tracked → revert to HEAD; new → OS trash). */
  discardFiles: (cwd: string, paths: string[]): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:discardFiles', { cwd, paths }),
  /** Apply one hunk's patch to the index / worktree (stage|unstage|discard). */
  applyPatch: (
    cwd: string,
    patch: string,
    mode: 'stage' | 'unstage' | 'discard',
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:applyPatch', { cwd, patch, mode }),
  /** `amend` folds the staged work into HEAD and replaces its message. */
  commit: (
    cwd: string,
    summary: string,
    description?: string,
    opts?: { amend?: boolean },
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:commit', { cwd, summary, description, amend: opts?.amend === true }),
  /** Cherry-pick a commit onto HEAD (a merge commit against its first
   * parent). `conflicts` = stopped for the merge view; `code: 'EEMPTY'` =
   * its change is already there (the pick was called off). */
  cherryPick: (
    cwd: string,
    sha: string,
  ): Promise<{ ok?: true; conflicts?: boolean; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:cherryPick', { cwd, sha }),
  /** Revert a commit HEAD contains - a new commit that undoes it. */
  revert: (
    cwd: string,
    sha: string,
  ): Promise<{ ok?: true; conflicts?: boolean; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:revert', { cwd, sha }),
  /** Move the checked-out branch to `sha` (soft / mixed / hard). */
  reset: (
    cwd: string,
    sha: string,
    mode: GitResetMode,
  ): Promise<{ ok?: true; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:reset', { cwd, sha, mode }),
  /** A merge request's two ends: the head ref's tip and its merge-base with
   * the base ref. `code: 'ENOREF'` = a ref this clone has not fetched. */
  mergeBase: (
    cwd: string,
    base: string,
    head: string,
  ): Promise<{ base?: string; head?: string; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:mergeBase', { cwd, base, head }),
  /** Whether HEAD contains `sha` (`merge-base --is-ancestor`). */
  containsCommit: (
    cwd: string,
    sha: string,
  ): Promise<{ contained?: boolean; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:containsCommit', { cwd, sha }),
  /** A commit's subject and body (the Amend prefill). */
  commitMessage: (
    cwd: string,
    sha: string,
  ): Promise<{ subject?: string; body?: string; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:commitMessage', { cwd, sha }),
  /** Whether (and how) a commit's message can be rewritten right now. */
  rewordInfo: (
    cwd: string,
    sha: string,
  ): Promise<{ info?: GitRewordInfo; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:rewordInfo', { cwd, sha }),
  /** Rewrite a commit's subject (HEAD → amend; older → scripted rebase reword). */
  reword: (
    cwd: string,
    sha: string,
    subject: string,
  ): Promise<{ ok?: true; sha?: string; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:reword', { cwd, sha, subject }),
  /** `code: 'ENOUPSTREAM'` = the branch has no upstream - prompt and use
   * pushSetUpstream instead. */
  push: (
    cwd: string,
    opts?: { force?: boolean },
  ): Promise<{ ok?: true; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:push', { cwd, force: opts?.force === true }),
  /** First push of a new branch: push HEAD to remote/branch and set the upstream. */
  pushSetUpstream: (
    cwd: string,
    remote: string,
    branch: string,
  ): Promise<{ ok?: true; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:pushSetUpstream', { cwd, remote, branch }),
  pull: (cwd: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:pull', { cwd }),
  /** Stash the working tree. Untracked files ride along unless
   * `includeUntracked: false`; `keepIndex` leaves the staged work in place. */
  stashPush: (
    cwd: string,
    opts?: { message?: string; includeUntracked?: boolean; keepIndex?: boolean },
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:stashPush', { cwd, ...opts }),
  /** Pop `stash@{index}` - the newest when no index is given. */
  stashPop: (
    cwd: string,
    index?: number,
  ): Promise<{ ok?: true; conflicts?: boolean; error?: string }> =>
    ipcRenderer.invoke('git:stashPop', { cwd, index }),
  /** Restore `stash@{index}` and keep it. */
  stashApply: (
    cwd: string,
    index: number,
  ): Promise<{ ok?: true; conflicts?: boolean; error?: string }> =>
    ipcRenderer.invoke('git:stashApply', { cwd, index }),
  stashDrop: (cwd: string, index: number): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:stashDrop', { cwd, index }),
  checkout: (cwd: string, ref: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:checkout', { cwd, ref }),
  /** Tag `at` (a commit sha or branch name; HEAD when omitted). A message
   * makes the tag annotated; without one it is lightweight. */
  createTag: (
    cwd: string,
    name: string,
    message?: string,
    at?: string,
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:createTag', { cwd, name, message, at }),
  /** Tags the remote holds (`ls-remote --tags`), each with the COMMIT it
   * points at. A network read: error = unreachable, not "no tags". */
  remoteTags: (
    cwd: string,
    remote?: string,
  ): Promise<{ tags?: { name: string; sha: string }[]; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:remoteTags', { cwd, remote }),
  /** Drop remote-tracking refs of branches the remotes deleted (`git
   * remote prune`, every remote). `pruned` = the refs removed; `error` =
   * a remote could not be reached (the others are still pruned). */
  pruneRemotes: (cwd: string): Promise<{ pruned?: string[]; error?: string; code?: string }> =>
    ipcRenderer.invoke('git:pruneRemotes', { cwd }),
  /** Push one tag by its full ref to `remote` (origin when omitted). */
  pushTag: (cwd: string, name: string, remote?: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:pushTag', { cwd, name, remote }),
  /** Delete a tag locally, or on the remote (the local ref stays). */
  deleteTag: (
    cwd: string,
    name: string,
    scope: 'local' | 'remote',
    remote?: string,
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:deleteTag', { cwd, name, scope, remote }),
  /** Delete `name` on `remote` (`git push --delete`); its remote-tracking ref goes too. */
  deleteRemoteBranch: (
    cwd: string,
    remote: string,
    name: string,
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:deleteRemoteBranch', { cwd, remote, name }),
  /** Rename a local branch (`git branch -m`); the remote keeps the old name. */
  renameBranch: (cwd: string, from: string, to: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:renameBranch', { cwd, from, to }),
  /** Point `branch` at a remote-tracking branch; null removes the upstream. */
  setUpstream: (
    cwd: string,
    branch: string,
    upstream: string | null,
  ): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:setUpstream', { cwd, branch, upstream }),
  /**
   * `background`: the Changes tool's quiet fetch - on a remote host it runs
   * with nothing that could prompt (no askpass, no credential manager UI).
   */
  fetch: (cwd: string, opts?: { background?: boolean }): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('git:fetch', { cwd, background: opts?.background === true }),
};
