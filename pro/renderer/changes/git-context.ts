import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';
import type {
  CommitAvatars,
  GitCommit,
  GitCommitFile,
  GitConflict,
  GitLog,
  GitNumstatEntry,
  GitRefs,
  GitResetMode,
  GitRewordInfo,
  GitStatus,
  GitRemoteTag,
} from '@renderer/lib/git/types';
import type { DiffRequest } from './changes-commit-panel';

// Context + hook for the Changes tool's git client (git-provider.tsx provides
// it). Core reads only the status half, through its own context
// (`@renderer/lib/git/context`), which the same provider fills.

/** The mutating action currently in flight - one at a time, gates the buttons. */
export type GitAction =
  | 'fetch'
  | 'push'
  | 'pull'
  | 'stash'
  | 'pop'
  | 'checkout'
  | 'branch'
  | 'tag'
  | 'commit'
  | 'reword'
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'hunk'
  | 'resolve'
  | 'merge'
  | 'worktree'
  | 'cherry-pick'
  | 'revert'
  | 'reset';

export type GitDiffResult = { diff?: string; binary?: boolean; error?: string };

/** Outcome of a mutating action (also reflected in `error`); lets callers chain
 * follow-ups, e.g. the delete-unmerged-branch confirm-and-force flow. */
export type GitActionResult = { ok: boolean; error: string | null };

/** A cherry-pick / revert / stash restore: `conflicts` = it stopped on
 * unmerged paths (the merge view has been asked to open). */
export type GitApplyResult = GitActionResult & { conflicts: boolean };

/** A merge's outcome: `conflicts` = unmerged paths await resolution,
 * `upToDate` = nothing to merge, otherwise the result sits staged with
 * `message` (git's prepared MERGE_MSG) ready to commit. */
export type GitMergeResult = GitActionResult & {
  conflicts: boolean;
  upToDate: boolean;
  message: string | null;
};

/** What the Changes view's content area shows instead of the graph: a
 * working-tree / index diff, the merge resolver for an unmerged file, or one
 * file of a commit (an MR's files are commit diffs between its two ends). */
export type ChangesOpenDiff =
  | { kind: 'worktree'; request: DiffRequest }
  | { kind: 'merge'; request: DiffRequest }
  | {
      kind: 'commit';
      sha: string;
      parent: string | null;
      path: string;
      origPath: string | null;
      letter: string;
    };

export type GitContextValue = {
  /** The checkout everything here reads and writes: the session's folder, or
   * the worktree picked in the Changes tool. Null when there's no project. */
  cwd: string | null;
  /** The project this workspace shows - for integration scope lookups
   * (e.g. the commit panel's identity-mismatch warning). */
  projectId: string | null;
  /** Point the Changes tool at another checkout of the same repo (a WORKTREES
   * row); null returns it to the session's own folder. Closing the overlay
   * resets it - the surfaces behind it share this root. */
  setWorktree: (path: string | null) => void;
  /** Working-tree + branch state; null until the first load. `repo:false` = not a repo. */
  status: GitStatus | null;
  /** Branches/remotes/worktrees/stashes/tags; loaded while the Changes overlay is open. */
  refs: GitRefs | null;
  /** Commit history (--all or `graphRef`, date order); loaded while the Changes overlay is open. */
  log: GitLog | null;
  /** Total commits reachable in the graph's scope - arrives after the log
   * (counting walks the full history); null until known. */
  logTotal: number | null;
  /** Grow the log window (the graph hit its bottom). Doubles the loaded
   * range; no-op while the previous growth is still loading. */
  extendLog: () => void;
  /** Pending request to scroll the graph to a commit (a tag click in the
   * dock); the graph consumes it via `ackReveal` once the row is loaded. */
  reveal: { sha: string } | null;
  /** Locate a ref/tag's commit: grows the log window past its row and asks
   * the graph to scroll there. A commit outside a soloed branch falls back
   * to the all-branches scope. `selectSha` reveals a different row once the
   * window reaches the target - a stash node scrolls via its parent commit
   * (the stash sha itself is outside the log scope) but selects the stash. */
  revealCommit: (target: string, selectSha?: string) => Promise<void>;
  ackReveal: () => void;
  /** Author avatars from the connected hosting provider; null/empty = use fallbacks. */
  avatars: CommitAvatars | null;
  /** Branch the graph is scoped (soloed) to; null = all branches. */
  graphRef: string | null;
  setGraphRef: (ref: string | null) => void;
  /** Commit selected in the graph (the Changes view's right panel shows its
   * files); null = the working tree. Held here, not in the view, so switching
   * rail tabs - which unmounts the view - doesn't drop the selection. */
  selectedCommit: GitCommit | null;
  setSelectedCommit: Dispatch<SetStateAction<GitCommit | null>>;
  /** The diff the Changes view has open; null = the graph. Held here for the
   * same reason as `selectedCommit`: leaving the tool for another rail tab
   * unmounts the view, and coming back must show the same file. */
  openDiff: ChangesOpenDiff | null;
  setOpenDiff: Dispatch<SetStateAction<ChangesOpenDiff | null>>;
  /** True while the first log/refs load for this repo is still in flight. */
  loadingHistory: boolean;
  /** Last failed action's message; cleared by the next success (or explicitly). */
  error: string | null;
  clearError: () => void;
  busy: GitAction | null;
  /** Re-pull everything that's currently loaded. */
  refresh: () => void;
  /** One-off unified diff for a file (parsed by the caller). `head` diffs the
   * worktree against HEAD (staged + unstaged in one view). */
  loadDiff: (
    path: string,
    opts: { staged?: boolean; untracked?: boolean; head?: boolean },
  ) => Promise<GitDiffResult>;
  /** Per-file ±line counts of the uncommitted work (vs HEAD) - the
   * session-changes drawer's rows. Binary files count null. */
  loadNumstat: () => Promise<{ entries?: GitNumstatEntry[]; error?: string }>;
  /** One file's change within one commit (vs its first parent). */
  loadCommitDiff: (path: string, sha: string, parent: string | null) => Promise<GitDiffResult>;
  /** The files one commit touched. */
  loadCommitFiles: (
    sha: string,
    parent: string | null,
  ) => Promise<{ files?: GitCommitFile[]; error?: string }>;
  /** Index version of a file - the editor gutter's diff base. `content: null`
   * = not in the index (untracked): every line counts as new. */
  loadFileBase: (
    path: string,
  ) => Promise<{ content?: string | null; binary?: boolean; error?: string }>;
  /** Raw bytes of one git blob (`git show <rev>:<path>`) - the Changes image
   * preview's staged/committed sides. `spec` is a full rev:path object name.
   * `code: 'ENOENT'` = no such object (e.g. the added side has no parent blob). */
  loadBlobBytes: (spec: string) => Promise<{ bytes?: Uint8Array; error?: string; code?: string }>;
  /** The three stages (+ side labels) of one conflicted file - the merge
   * view's input. `path` is repo-root-relative, as git status reports it. */
  loadConflict: (
    path: string,
  ) => Promise<{ conflict?: GitConflict; binary?: boolean; error?: string }>;
  /** Write a resolved merge to the file and stage it (ends its conflict state). */
  resolveConflict: (path: string, content: string) => Promise<GitActionResult>;
  /** Merge a branch into the current one (--no-ff --no-commit). */
  merge: (branch: string) => Promise<GitMergeResult>;
  /** Conclude a pending merge with git's prepared message. */
  commitMerge: () => Promise<GitActionResult>;
  /** Call off the paused merge/rebase/cherry-pick (`git <op> --abort`). */
  abortMerge: () => Promise<GitActionResult>;
  /** Bumped when something (the dock's branch-drop merge) wants the merge view
   * opened for the first conflicted file; changes-view.tsx consumes it. */
  mergeViewNonce: number;
  requestMergeView: () => void;
  fetchRemote: () => Promise<GitActionResult>;
  /** Push, or - when the current branch has no upstream - open the
   * "push to which remote/branch?" prompt (the graph's banner) instead. A
   * push the remote rejects because the branch was rewritten (amend, reset)
   * offers a force push (`--force-with-lease`) after a confirm. */
  push: () => Promise<GitActionResult>;
  /** Open prompt for the first push of `branch`; null = closed. */
  pushPrompt: { branch: string } | null;
  /** Answer the prompt: push HEAD to remote/branch and set the upstream.
   * Closes the prompt on success; failures keep it open (error shows). */
  confirmPushUpstream: (remote: string, branch: string) => Promise<GitActionResult>;
  cancelPushPrompt: () => void;
  pull: () => Promise<GitActionResult>;
  /** Stash the working tree (untracked files included unless told
   * otherwise; `keepIndex` leaves the staged work in place). */
  stashPush: (opts?: {
    message?: string;
    includeUntracked?: boolean;
    keepIndex?: boolean;
  }) => Promise<GitActionResult>;
  /** Pop `stash@{index}` - the newest without one. A conflicting restore
   * keeps the stash and opens the merge view. */
  stashPop: (index?: number) => Promise<GitApplyResult>;
  /** Restore `stash@{index}` and keep it. */
  stashApply: (index: number) => Promise<GitApplyResult>;
  stashDrop: (index: number) => Promise<GitActionResult>;
  checkout: (ref: string) => Promise<GitActionResult>;
  /** Create a branch from `from` (a commit sha) or HEAD; `checkout` also switches to it. */
  createBranch: (name: string, checkout: boolean, from?: string) => Promise<GitActionResult>;
  deleteBranch: (name: string, force: boolean) => Promise<GitActionResult>;
  renameBranch: (from: string, to: string) => Promise<GitActionResult>;
  /** Delete `branch` on `remote` (the local branch, if any, stays). */
  deleteRemoteBranch: (remote: string, branch: string) => Promise<GitActionResult>;
  /** Point a local branch at a remote-tracking branch; null unsets it. */
  setUpstream: (branch: string, upstream: string | null) => Promise<GitActionResult>;
  /** Apply a commit HEAD does not contain as a new commit on HEAD. Conflicts
   * open the merge view; the commit panel continues or aborts it. */
  cherryPick: (sha: string) => Promise<GitApplyResult>;
  /** A new commit that undoes one HEAD contains. */
  revert: (sha: string) => Promise<GitApplyResult>;
  /** Move the checked-out branch to `sha`. */
  reset: (sha: string, mode: GitResetMode) => Promise<GitActionResult>;
  /** Tag `at` (a commit sha or branch name; HEAD when omitted); a message makes
   * the tag annotated; `push` sends it to `tagRemote` right away (a failed push
   * keeps the tag). On success the tagged commit is revealed + selected. */
  createTag: (
    name: string,
    message: string | null,
    at?: string,
    push?: boolean,
  ) => Promise<GitActionResult>;
  /** Tags on the remote tag actions target (name + commit) - null until read,
   * or when the remote could not be reached (unknown, not "unpushed"). */
  remoteTags: GitRemoteTag[] | null;
  /** The remote tag actions go to: `origin` when it exists, else the first
   * remote; null without any remote. */
  tagRemote: string | null;
  /**
   * The remote a branch is published to (origin, else the first) - `tagRemote`
   * when the refs are loaded, else read now: they load only while the Changes
   * tool is open, and the session drawer pushes with it closed. Null = none.
   */
  resolvePushRemote: () => Promise<string | null>;
  /** Push one tag to `tagRemote`. */
  pushTag: (name: string) => Promise<GitActionResult>;
  /** Delete a tag locally, or on `tagRemote` (the local ref stays). */
  deleteTag: (name: string, scope: 'local' | 'remote') => Promise<GitActionResult>;
  /** Remove a worktree by absolute path; `force` for a dirty/locked one. */
  worktreeRemove: (path: string, force?: boolean) => Promise<GitActionResult>;
  /** `amend` folds the staged work into HEAD and replaces its message. */
  commit: (
    summary: string,
    description: string,
    opts?: { amend?: boolean },
  ) => Promise<GitActionResult>;
  /** A merge request's two ends (see `git:mergeBase`); `code: 'ENOREF'` =
   * a ref this clone has not fetched. */
  loadMergeBase: (
    base: string,
    head: string,
  ) => Promise<{ base?: string; head?: string; error?: string; code?: string }>;
  /** Whether HEAD contains `sha`, asked of git (null = could not tell). */
  commitInHead: (sha: string) => Promise<boolean | null>;
  /** A commit's subject and body - the commit panel's Amend prefill. */
  loadCommitMessage: (sha: string) => Promise<{ subject?: string; body?: string; error?: string }>;
  /** Whether (and how) `sha`'s message can be rewritten right now. */
  loadRewordInfo: (sha: string) => Promise<{ info?: GitRewordInfo; error?: string }>;
  /** Rewrite a commit's subject (HEAD → amend; older → rebase reword). */
  reword: (sha: string, subject: string) => Promise<GitActionResult>;
  stagePaths: (paths: string[]) => Promise<GitActionResult>;
  unstagePaths: (paths: string[]) => Promise<GitActionResult>;
  discardAll: () => Promise<GitActionResult>;
  /** Discard changes to specific files (tracked → revert to HEAD; new → Trash). */
  discardFiles: (paths: string[]) => Promise<GitActionResult>;
  applyHunk: (patch: string, mode: 'stage' | 'unstage' | 'discard') => Promise<GitActionResult>;
};

export const GitContext = createContext<GitContextValue | null>(null);

export function useGit(): GitContextValue {
  const value = useContext(GitContext);
  if (!value) throw new Error('useGit must be used inside the Changes GitProvider');
  return value;
}

/**
 * Like useGit, but tolerates missing context - for components that also render
 * outside a GitProvider (the file explorer / editors in detached tear-off
 * windows), where git affordances simply switch off.
 */
export function useGitOptional(): GitContextValue | null {
  return useContext(GitContext);
}
