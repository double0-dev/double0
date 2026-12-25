import { ipcMain } from 'electron';
import type { IpcRegistrar } from '@main/pro-ipc';
import {
  REF_SEP,
  parseCommitFiles,
  parseCommits,
  parseNumstat,
  parsePrunedRefs,
  parseRemoteTags,
  parseStatus,
  parseTrack,
} from '@main/git-parse';
import { type GitConflict, type GitLog, type GitResetMode } from '@main/git-types';
import { runtimeFor } from '@main/host-runtime';
import { isTrustedSender } from '@main/ipc-util';
import { shellCommandPath, shellPath } from '@main/shell-path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  type ErrResult,
  HISTORY_SCOPE,
  INVALID_PATH,
  MAX_OUTPUT_BYTES,
  NOT_REPO,
  NO_REPO_LOG,
  REWORD_BLOCKED,
  type RunResult,
  UNTRACKED_ALL,
  UNTRUSTED,
  capCache,
  gitError,
  hostFs,
  isAbsolute,
  isNonEmptyStr,
  isSha,
  join,
  maybeWriteCommitGraph,
  mutate,
  probeReword,
  readMergeMsg,
  relative,
  remoteGitError,
  runGit,
  runGitBinary,
  spawnError,
  stashParentTips,
  trashPath,
  untrackedNumstat,
} from '@main/git';

/**
 * The git client's handlers - everything only the Changes tool window and the
 * review drawer call: history, graph and log reads, diffs, staging, commit,
 * merge, cherry-pick / revert / reset, stash, branches beyond a session's own,
 * tags, fetch / pull / push. They
 * run on core's git plumbing (`@main/git`: `runGit`, the parsers, the
 * watchers); core keeps what sessions, worktrees and the explorer need.
 */

// Cherry-pick a commit onto HEAD, or revert one HEAD contains. A merge
// commit is taken against its first parent (`-m 1`) - the side the branch
// it was merged into saw. Three outcomes besides failure: applied (a new
// commit), stopped on conflicts (the merge view + commit panel conclude it),
// or empty - the change is already there, so the stopped pick is called off
// rather than left waiting for a commit that has nothing in it.
async function applyCommit(
  op: 'cherry-pick' | 'revert',
  cwd: string,
  sha: string,
): Promise<{ ok: true; conflicts: boolean } | ErrResult> {
  try {
    const parents = await runGit(cwd, ['rev-list', '--parents', '-n', '1', sha]);
    if (parents.code !== 0) return gitError(parents, 'Unknown commit');
    const isMerge = parents.stdout.trim().split(/\s+/).length > 2;
    const mainline = isMerge ? ['-m', '1'] : [];
    const args =
      op === 'cherry-pick'
        ? ['cherry-pick', ...mainline, sha]
        : ['revert', '--no-edit', ...mainline, sha];
    // Nothing here may wait on an editor: git would block on a terminal
    // that does not exist.
    const r = await runGit(cwd, args, { timeoutMs: 120_000, env: { GIT_EDITOR: 'true' } });
    if (r.code === 0) return { ok: true, conflicts: false };
    const out = r.stdout + r.stderr;
    if (/is now empty|nothing to commit/i.test(out)) {
      await runGit(cwd, [op, '--abort']).catch(() => {});
      return {
        error:
          op === 'cherry-pick'
            ? 'Nothing to cherry-pick - its changes are already on this branch'
            : 'Nothing to revert - its changes are already undone',
        code: 'EEMPTY',
      };
    }
    if (/CONFLICT|could not (apply|revert)|after resolving the conflicts/i.test(out)) {
      return { ok: true, conflicts: true };
    }
    return gitError(r, op === 'cherry-pick' ? 'Could not cherry-pick' : 'Could not revert');
  } catch (err) {
    return spawnError(err);
  }
}

// Move the checked-out branch to `sha`. The mode is an allowlist - a
// payload can never smuggle another flag onto the command line; the
// renderer's dialog is the confirm for `hard`.
const RESET_MODES: readonly GitResetMode[] = ['soft', 'mixed', 'hard'];

/** `stash@{n}` for a stash index; false for anything but a small whole number. */
const stashRef = (v: unknown): string | false =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100_000 ? `stash@{${v}}` : false;

// Applying (or popping) a stash onto a changed tree can conflict: git keeps
// the stash then, and the conflicts resolve like a merge's.
const stashRestore = async (
  cwd: string,
  args: string[],
  fallback: string,
): Promise<{ ok: true; conflicts: boolean } | ErrResult> => {
  try {
    const r = await runGit(cwd, args);
    if (r.code === 0) return { ok: true, conflicts: false };
    if (/CONFLICT/i.test(r.stdout + r.stderr)) return { ok: true, conflicts: true };
    return gitError(r, fallback);
  } catch (err) {
    return spawnError(err);
  }
};

/** A remote name as a git argument: absent = origin; option-shaped or
 * blank = unusable (false). */
const remoteArg = (v: unknown): string | false => {
  if (v === undefined || v === null) return 'origin';
  if (!isNonEmptyStr(v)) return false;
  const remote = v.trim();
  return !remote || remote.startsWith('-') || /\s/.test(remote) ? false : remote;
};
const tagArg = (v: unknown): string | false => {
  if (!isNonEmptyStr(v)) return false;
  const name = v.trim();
  return !name || name.startsWith('-') ? false : name;
};

/** A local branch name as a git argument; false for blank / option-shaped. */
const branchArg = (v: unknown): string | false => {
  if (!isNonEmptyStr(v)) return false;
  const name = v.trim();
  return !name || name.startsWith('-') || /\s/.test(name) ? false : name;
};

export const CLIENT_CHANNELS = [
  'git:numstat',
  'git:refsTrack',
  'git:log',
  'git:logTotal',
  'git:locate',
  'git:diff',
  'git:commitFiles',
  'git:showBinary',
  'git:conflict',
  'git:resolve',
  'git:merge',
  'git:commitMerge',
  'git:abortMerge',
  'git:stage',
  'git:unstage',
  'git:discardAll',
  'git:discardFiles',
  'git:applyPatch',
  'git:commit',
  'git:cherryPick',
  'git:revert',
  'git:reset',
  'git:commitMessage',
  'git:containsCommit',
  'git:mergeBase',
  'git:rewordInfo',
  'git:reword',
  'git:push',
  'git:pushSetUpstream',
  'git:pull',
  'git:stashPush',
  'git:stashPop',
  'git:stashApply',
  'git:stashDrop',
  'git:checkout',
  'git:createTag',
  'git:remoteTags',
  'git:pruneRemotes',
  'git:pushTag',
  'git:deleteTag',
  'git:deleteRemoteBranch',
  'git:renameBranch',
  'git:setUpstream',
  'git:fetch',
] as const;

export function registerGitClientIpc(ipc: IpcRegistrar = ipcMain): () => void {
  // The full reachable-commit count behind the toolbar's "N commits" - split
  // from git:log because `rev-list --count` walks the entire history (by far
  // the slowest read on big repos) while the count only changes when a ref tip
  // or HEAD moves. A cheap O(refs) fingerprint guards a cache, so the walk
  // re-runs only when history actually changed.
  const totalCache = new Map<string, { fingerprint: string; total: number }>();

  /**
   * Per-file added/removed line counts of the uncommitted work (worktree vs
   * HEAD, so staged edits count too) - the session-changes drawer's file rows.
   * Binary files report null counts. Untracked files follow the diff's entries
   * as all-added (see untrackedNumstat); an unborn HEAD degrades to the
   * unstaged-only diff.
   */
  ipc.handle('git:numstat', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    try {
      let r = await runGit(cwd, ['diff', '--numstat', '-z', '-M', 'HEAD']);
      if (r.code !== 0 && /bad revision|ambiguous argument/i.test(r.stderr)) {
        r = await runGit(cwd, ['diff', '--numstat', '-z', '-M']);
      }
      if (r.code !== 0) {
        if (NOT_REPO.test(r.stderr)) return { entries: [] };
        return gitError(r, 'Could not read diff stats');
      }
      return { entries: [...parseNumstat(r.stdout), ...(await untrackedNumstat(cwd))] };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Per-branch ahead/behind/gone vs upstream - split out of git:refs because
  // %(upstream:track) walks the graph once per branch. The renderer paints the
  // branch list immediately and merges this in when it lands.
  ipc.handle('git:refsTrack', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    try {
      const started = Date.now();
      const r = await runGit(payload.cwd, [
        'for-each-ref',
        'refs/heads',
        `--format=%(refname:short)${REF_SEP}%(upstream:track)`,
      ]);
      if (r.code !== 0) return { track: {} };
      maybeWriteCommitGraph(payload.cwd, Date.now() - started);
      const track: Record<string, { ahead: number; behind: number; gone: boolean }> = {};
      for (const line of r.stdout.split('\n')) {
        if (!line) continue;
        const [name, t] = line.split(REF_SEP);
        if (name && t) track[name] = parseTrack(t);
      }
      return { track };
    } catch (err) {
      return spawnError(err);
    }
  });

  ipc.handle('git:log', async (e, payload: { cwd?: unknown; limit?: unknown; ref?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    const limit = typeof payload.limit === 'number' && payload.limit > 0 ? payload.limit : 300;
    // Optional branch scope: history reachable from one ref instead of
    // HISTORY_SCOPE.
    // Renderer-supplied; refuse anything option-shaped.
    const ref = isNonEmptyStr(payload.ref) && !payload.ref.startsWith('-') ? payload.ref : null;
    try {
      // The remote list (for classifying decorations) and HEAD don't depend
      // on the log - one parallel round. The full-history commit count lives
      // in git:logTotal: `rev-list --count` walks everything and would hold
      // the visible commits hostage on big repos.
      const started = Date.now();
      const tips = ref ? [] : await stashParentTips(cwd);
      // --date-order, not --topo-order: both guarantee parents never before
      // children (which the lane layout needs - plain date order can break
      // it under clock skew), but topo groups each branch's commits into one
      // contiguous run, so on busy repos every fork lane stays open until
      // its branch finally shows up thousands of rows later - the graph
      // degrades into a wall of through-lanes. Date order interleaves
      // parallel chains chronologically and lanes close within a few rows.
      const [r, remotesOut, head] = await Promise.all([
        runGit(cwd, [
          'log',
          ...(ref ? [ref] : [...HISTORY_SCOPE, ...tips]),
          '--date-order',
          `--max-count=${limit}`,
          '--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1e',
        ]),
        runGit(cwd, ['remote']),
        runGit(cwd, ['rev-parse', 'HEAD']),
      ]);
      if (r.code !== 0) {
        if (NOT_REPO.test(r.stderr)) return { log: NO_REPO_LOG };
        // An empty repo (no commits yet) exits 128 with a different message.
        if (/does not have any commits yet|bad default revision/i.test(r.stderr)) {
          return { log: { repo: true, commits: [], headSha: null } satisfies GitLog };
        }
        return gitError(r, 'Could not read git log');
      }
      maybeWriteCommitGraph(cwd, Date.now() - started);
      const remoteNames = new Set(remotesOut.stdout.split('\n').filter(Boolean));
      const commits = parseCommits(r.stdout, remoteNames);
      const log: GitLog = {
        repo: true,
        commits,
        headSha: head.code === 0 ? head.stdout.trim() : null,
      };
      return { log };
    } catch (err) {
      return spawnError(err);
    }
  });
  ipc.handle('git:logTotal', async (e, payload: { cwd?: unknown; ref?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    const ref = isNonEmptyStr(payload.ref) && !payload.ref.startsWith('-') ? payload.ref : null;
    try {
      const [tips, head] = await Promise.all([
        runGit(cwd, ['for-each-ref', '--format=%(objectname) %(refname)']),
        runGit(cwd, ['rev-parse', 'HEAD']),
      ]);
      const key = `${cwd}\u0000${ref ?? '--all'}`;
      // refs/stash is part of for-each-ref, so stashing/popping (which moves
      // the stash-parent tips below) invalidates the cache too.
      const fingerprint = `${head.stdout.trim()}\n${tips.stdout}`;
      const hit = totalCache.get(key);
      if (hit && hit.fingerprint === fingerprint) return { total: hit.total };
      const started = Date.now();
      const stashTips = ref ? [] : await stashParentTips(cwd);
      const r = await runGit(cwd, [
        'rev-list',
        ...(ref ? [ref] : [...HISTORY_SCOPE, ...stashTips]),
        '--count',
      ]);
      if (r.code !== 0) {
        if (NOT_REPO.test(r.stderr)) return { total: 0 };
        if (/does not have any commits yet|bad default revision/i.test(r.stderr)) {
          return { total: 0 };
        }
        return gitError(r, 'Could not count commits');
      }
      maybeWriteCommitGraph(cwd, Date.now() - started);
      const total = Number(r.stdout.trim()) || 0;
      totalCache.set(key, { fingerprint, total });
      capCache(totalCache);
      return { total };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Where a ref/tag's commit sits in the graph's ordering - the renderer grows
  // its log window past that row and scrolls there. `rev-parse <target>^{commit}`
  // dereferences annotated tags; the index is the sha's line in the same
  // --date-order walk git:log uses (one full walk - cheap with a commit-graph;
  // -1 = not reachable in the scope, or beyond the output cap).
  ipc.handle(
    'git:locate',
    async (e, payload: { cwd?: unknown; target?: unknown; ref?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.target)) return INVALID_PATH;
      const cwd = payload.cwd;
      const target = payload.target.trim();
      if (!target || target.startsWith('-')) return { error: 'Invalid ref', code: 'EINVAL' };
      const ref = isNonEmptyStr(payload.ref) && !payload.ref.startsWith('-') ? payload.ref : null;
      try {
        const sha = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`]);
        if (sha.code !== 0) return { error: `Could not resolve “${target}”`, code: 'ENOREF' };
        const resolved = sha.stdout.trim();
        const started = Date.now();
        const stashTips = ref ? [] : await stashParentTips(cwd);
        const order = await runGit(cwd, [
          'rev-list',
          ...(ref ? [ref] : [...HISTORY_SCOPE, ...stashTips]),
          '--date-order',
        ]);
        if (order.code !== 0) {
          if (NOT_REPO.test(order.stderr))
            return { error: 'Not a git repository', code: 'ENOREPO' };
          return gitError(order, 'Could not walk the history');
        }
        maybeWriteCommitGraph(cwd, Date.now() - started);
        const index = order.stdout.split('\n').indexOf(resolved);
        return { sha: resolved, index };
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  ipc.handle(
    'git:diff',
    async (
      e,
      payload: {
        cwd?: unknown;
        path?: unknown;
        staged?: unknown;
        untracked?: unknown;
        head?: unknown;
        sha?: unknown;
        parent?: unknown;
      },
    ) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.path)) return INVALID_PATH;
      const cwd = payload.cwd;
      try {
        let r: RunResult;
        if (isNonEmptyStr(payload.sha) && !payload.sha.startsWith('-')) {
          // A file's change within one commit: vs its first parent, or (for a
          // root commit, no parent) the whole file as introduced.
          const parent =
            isNonEmptyStr(payload.parent) && !payload.parent.startsWith('-')
              ? payload.parent
              : null;
          r = parent
            ? await runGit(cwd, [
                'diff',
                '--no-color',
                '-M',
                parent,
                payload.sha,
                '--',
                payload.path,
              ])
            : await runGit(cwd, [
                'diff-tree',
                '--root',
                '-r',
                '-p',
                '-M',
                '--no-color',
                '--no-commit-id',
                payload.sha,
                '--',
                payload.path,
              ]);
          if (r.code !== 0 && r.code !== 1) return gitError(r, 'Could not diff file');
        } else if (payload.untracked === true) {
          // A brand-new file has no tracked counterpart; --no-index against
          // /dev/null renders it as one all-added hunk (exit 1 = "differs").
          r = await runGit(cwd, [
            'diff',
            '--no-index',
            '--no-color',
            '--',
            '/dev/null',
            payload.path,
          ]);
          if (r.code > 1) return gitError(r, 'Could not diff file');
        } else if (payload.head === true) {
          // The file's full uncommitted change (staged + unstaged) vs HEAD -
          // the session-changes drawer's view. An unborn HEAD (no commits yet)
          // degrades to the plain worktree diff.
          r = await runGit(cwd, ['diff', '--no-color', 'HEAD', '--', payload.path]);
          if (r.code !== 0 && r.code !== 1 && /bad revision|ambiguous argument/i.test(r.stderr)) {
            r = await runGit(cwd, ['diff', '--no-color', '--', payload.path]);
          }
          if (r.code !== 0 && r.code !== 1) return gitError(r, 'Could not diff file');
        } else {
          const args = ['diff', '--no-color'];
          if (payload.staged === true) args.push('--cached');
          r = await runGit(cwd, [...args, '--', payload.path]);
          if (r.code !== 0 && r.code !== 1) return gitError(r, 'Could not diff file');
        }
        if (r.stdout.length > 2 * 1024 * 1024) {
          return { error: 'Diff is too large to display', code: 'TOO_LARGE' };
        }
        const binary = /^Binary files /m.test(r.stdout);
        return { diff: r.stdout, binary };
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  // Files touched by one commit (vs its first parent; --root covers the first
  // commit). `-z --name-status` output alternates status / path tokens, with a
  // second path token after renames/copies.
  ipc.handle(
    'git:commitFiles',
    async (e, payload: { cwd?: unknown; sha?: unknown; parent?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.sha)) return INVALID_PATH;
      if (payload.sha.startsWith('-')) return INVALID_PATH;
      const parent =
        isNonEmptyStr(payload.parent) && !payload.parent.startsWith('-') ? payload.parent : null;
      try {
        const r = parent
          ? await runGit(payload.cwd, ['diff', '--name-status', '-z', '-M', parent, payload.sha])
          : await runGit(payload.cwd, [
              'diff-tree',
              '--root',
              '-r',
              '--name-status',
              '-z',
              '-M',
              '--no-commit-id',
              payload.sha,
            ]);
        if (r.code !== 0) return gitError(r, 'Could not read the commit');
        return { files: parseCommitFiles(r.stdout) };
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  // Raw bytes of one git blob (`git show <rev>:<path>`) - the Changes image
  // preview. `spec` is a full rev:path object name built renderer-side from
  // git-reported data (e.g. `HEAD:a.png`, `:0:a.png`, `<sha>:a.png`). A missing
  // object (the added side has no parent blob) resolves `ENOENT`, which the
  // viewer treats as "this side doesn't exist" rather than an error.
  ipc.handle('git:showBinary', async (e, payload: { cwd?: unknown; spec?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.spec)) return INVALID_PATH;
    // A leading '-' would be read as an option, not an object - refuse it.
    if (payload.spec.startsWith('-')) return INVALID_PATH;
    try {
      const r = await runGitBinary(payload.cwd, ['show', payload.spec]);
      if (r.code !== 0) {
        if (NOT_REPO.test(r.stderr)) return { error: 'Not a git repository', code: 'ENOREPO' };
        return { error: r.stderr.trim() || 'No such object', code: 'ENOENT' };
      }
      if (r.stdout.length >= MAX_OUTPUT_BYTES) {
        return { error: 'Image is too large to preview', code: 'TOO_LARGE' };
      }
      return { bytes: r.stdout };
    } catch (err) {
      return spawnError(err);
    }
  });

  // The three index stages of an unmerged file (`git show :N:<path>`) plus
  // labels for the two sides - the merge-conflict view's input. Stage 1 is the
  // common ancestor, 2 ours (HEAD), 3 theirs (the incoming commit); a missing
  // stage (add/add, modify/delete) resolves to null content. `path` is
  // repo-root-relative, exactly as git:status reported it - the `:N:<path>`
  // form resolves it the same way regardless of cwd.
  ipc.handle('git:conflict', async (e, payload: { cwd?: unknown; path?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.path)) return INVALID_PATH;
    const cwd = payload.cwd;
    const path = payload.path;
    if (path.startsWith('-') || isAbsolute(path)) return INVALID_PATH;
    try {
      const [baseR, oursR, theirsR] = await Promise.all(
        ([1, 2, 3] as const).map((n) => runGit(cwd, ['show', `:${n}:${path}`])),
      );
      const stage = (r: RunResult): string | null => (r.code === 0 ? r.stdout : null);
      const base = stage(baseR);
      const ours = stage(oursR);
      const theirs = stage(theirsR);
      if (ours == null && theirs == null) {
        if (NOT_REPO.test(oursR.stderr)) return { error: 'Not a git repository', code: 'ENOREPO' };
        return { error: 'The file has no conflict to resolve', code: 'ENOCONFLICT' };
      }
      for (const content of [base, ours, theirs]) {
        if (content == null) continue;
        if (content.length > 2 * 1024 * 1024) {
          return { error: 'File is too large to merge here', code: 'TOO_LARGE' };
        }
        if (content.slice(0, 8000).includes('\0')) return { binary: true };
      }
      const head = await runGit(cwd, ['rev-parse', '--short', 'HEAD']);
      let theirsSha: string | null = null;
      let op: GitConflict['op'] = null;
      for (const [ref, kind] of [
        ['MERGE_HEAD', 'merge'],
        ['REBASE_HEAD', 'rebase'],
        ['CHERRY_PICK_HEAD', 'cherry-pick'],
        ['REVERT_HEAD', 'revert'],
      ] as const) {
        const r = await runGit(cwd, ['rev-parse', '--short', '--verify', '--quiet', ref]);
        if (r.code === 0 && r.stdout.trim()) {
          // Octopus merges list one sha per line; the first is the usual case.
          theirsSha = r.stdout.trim().split('\n')[0];
          op = kind;
          break;
        }
      }
      let theirsName: string | null = null;
      if (theirsSha) {
        const named = await runGit(cwd, ['name-rev', '--name-only', '--exclude=tags/*', theirsSha]);
        const name = named.code === 0 ? named.stdout.trim() : '';
        if (name && name !== 'undefined') theirsName = name.replace(/^remotes\//, '');
      }
      const conflict: GitConflict = {
        base,
        ours,
        theirs,
        oursSha: head.code === 0 ? head.stdout.trim() : null,
        theirsSha,
        theirsName,
        op,
      };
      return { conflict };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Finish one file's conflict: write the resolved content to the worktree and
  // stage it (staging clears the unmerged index entries - that is how git
  // marks a path resolved).
  ipc.handle(
    'git:resolve',
    async (e, payload: { cwd?: unknown; path?: unknown; content?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.path)) return INVALID_PATH;
      if (typeof payload.content !== 'string') return { error: 'Invalid content', code: 'EINVAL' };
      const abs = join(payload.cwd, payload.path);
      const rel = relative(payload.cwd, abs);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return { error: 'File is outside the repository', code: 'EOUTSIDE' };
      }
      try {
        await hostFs(abs).writeFile(abs, payload.content, 'utf8');
        const r = await runGit(payload.cwd, ['add', '--', payload.path]);
        if (r.code !== 0) return gitError(r, 'Could not stage the resolved file');
        return { ok: true };
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  // Merge a branch into the current one, always stopping before the commit
  // (--no-commit; --no-ff so a merge commit naming both branches is what gets
  // committed, never a silent fast-forward). Three outcomes besides failure:
  // up to date (nothing staged), clean (result staged, MERGE_MSG prepared), or
  // conflicts (unmerged paths for the merge view). The renderer decides how to
  // conclude - git:commitMerge, the commit panel, or conflict resolution.
  ipc.handle('git:merge', async (e, payload: { cwd?: unknown; branch?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.branch)) return INVALID_PATH;
    const branch = payload.branch.trim();
    if (!branch || branch.startsWith('-')) return { error: 'Invalid branch name', code: 'EINVAL' };
    try {
      const r = await runGit(payload.cwd, ['merge', '--no-ff', '--no-commit', branch]);
      if (r.code === 0) {
        if (/already up to date/i.test(r.stdout)) return { ok: true, upToDate: true };
        return { ok: true, conflicts: false, message: await readMergeMsg(payload.cwd) };
      }
      if (/CONFLICT|automatic merge failed/i.test(r.stdout + r.stderr)) {
        return { ok: true, conflicts: true };
      }
      return gitError(r, 'Could not merge');
    } catch (err) {
      return spawnError(err);
    }
  });

  // Conclude a pending merge with git's own prepared message (.git/MERGE_MSG).
  ipc.handle('git:commitMerge', (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    return mutate(payload.cwd, ['commit', '--no-edit'], 'Could not commit the merge');
  });

  // Call off the paused operation (`git <op> --abort`): worktree and index
  // return to their pre-operation state. Probes the op the same way
  // git:conflict labels it - REBASE_HEAD before CHERRY_PICK_HEAD, because a
  // rebase stopped on a conflict can leave both behind.
  ipc.handle('git:abortMerge', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    try {
      for (const [ref, op] of [
        ['MERGE_HEAD', 'merge'],
        ['REBASE_HEAD', 'rebase'],
        ['CHERRY_PICK_HEAD', 'cherry-pick'],
        ['REVERT_HEAD', 'revert'],
      ] as const) {
        const probe = await runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]);
        if (probe.code !== 0) continue;
        const r = await runGit(cwd, [op, '--abort']);
        if (r.code !== 0) return gitError(r, `Could not abort the ${op}`);
        return { ok: true };
      }
      return { error: 'Nothing is in progress to abort', code: 'ENOMERGE' };
    } catch (err) {
      return spawnError(err);
    }
  });

  ipc.handle('git:stage', (e, payload: { cwd?: unknown; paths?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !Array.isArray(payload?.paths)) return INVALID_PATH;
    const paths = payload.paths.filter(isNonEmptyStr);
    if (paths.length === 0) return { ok: true };
    // -A so staging a deleted file records the deletion.
    return mutate(payload.cwd, ['add', '-A', '--', ...paths], 'Could not stage');
  });

  ipc.handle('git:unstage', async (e, payload: { cwd?: unknown; paths?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !Array.isArray(payload?.paths)) return INVALID_PATH;
    const paths = payload.paths.filter(isNonEmptyStr);
    if (paths.length === 0) return { ok: true };
    const first = await mutate(
      payload.cwd,
      ['restore', '--staged', '--', ...paths],
      'Could not unstage',
    );
    if ('ok' in first) return first;
    // On an unborn branch there's no HEAD to restore from - drop from the index.
    return mutate(
      payload.cwd,
      ['rm', '--cached', '-r', '--quiet', '--force', '--', ...paths],
      'Could not unstage',
    );
  });

  // Discard every unstaged change: tracked files restore to their index state;
  // untracked files go to the OS trash (recoverable - same choice as fs:delete).
  ipc.handle('git:discardAll', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    try {
      const st = await runGit(cwd, ['status', '--porcelain=v2', '-z', ...UNTRACKED_ALL]);
      if (st.code !== 0) return gitError(st, 'Could not read git status');
      const { files } = parseStatus(st.stdout);
      const tracked = files.filter((f) => !f.untracked && !f.conflicted && f.worktree !== ' ');
      if (tracked.length > 0) {
        const r = await mutate(
          cwd,
          ['restore', '--worktree', '--', ...tracked.map((f) => f.path)],
          'Could not discard changes',
        );
        if ('error' in r) return r;
      }
      for (const f of files.filter((x) => x.untracked)) {
        await trashPath(join(cwd, f.path)).catch(() => {});
      }
      return { ok: true };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Discard changes to specific files. Tracked files revert fully to HEAD (index
  // + worktree); files that were never committed (untracked, or a staged add)
  // are moved to the OS trash - mirroring the discard-vs-delete split the file's
  // context menu shows. Conflicted files are left to the merge-resolution flow.
  ipc.handle('git:discardFiles', async (e, payload: { cwd?: unknown; paths?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !Array.isArray(payload?.paths)) return INVALID_PATH;
    const cwd = payload.cwd;
    const wanted = new Set(payload.paths.filter(isNonEmptyStr));
    if (wanted.size === 0) return { ok: true };
    try {
      const st = await runGit(cwd, ['status', '--porcelain=v2', '-z', ...UNTRACKED_ALL]);
      if (st.code !== 0) return gitError(st, 'Could not read git status');
      const { files } = parseStatus(st.stdout);
      const targets = files.filter(
        (f) =>
          !f.conflicted && (wanted.has(f.path) || (f.origPath != null && wanted.has(f.origPath))),
      );
      const toTrash = targets.filter((f) => f.untracked || f.index === 'A');
      const toRestore = targets.filter((f) => !f.untracked && f.index !== 'A');
      if (toRestore.length > 0) {
        const paths = toRestore.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path]));
        const r = await mutate(
          cwd,
          ['restore', '--staged', '--worktree', '--', ...paths],
          'Could not discard changes',
        );
        if ('error' in r) return r;
      }
      for (const f of toTrash) {
        // Drop any staged "add" so no index entry lingers, then trash the file.
        if (f.index === 'A') {
          await runGit(cwd, ['restore', '--staged', '--', f.path]).catch(() => {});
        }
        await trashPath(join(cwd, f.path)).catch(() => {});
      }
      return { ok: true };
    } catch (err) {
      return spawnError(err);
    }
  });

  ipc.handle('git:applyPatch', (e, payload: { cwd?: unknown; patch?: unknown; mode?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.patch)) return INVALID_PATH;
    const mode = payload.mode;
    const args =
      mode === 'stage'
        ? ['apply', '--cached']
        : mode === 'unstage'
          ? ['apply', '--cached', '-R']
          : mode === 'discard'
            ? ['apply', '-R']
            : null;
    if (!args) return { error: 'Invalid mode', code: 'EINVAL' };
    return mutate(payload.cwd, [...args, '--whitespace=nowarn', '-'], 'Could not apply the hunk', {
      input: payload.patch,
    });
  });

  // `amend: true` folds whatever is staged into HEAD and replaces its message
  // (`commit --amend`); with nothing staged that is a message-only rewrite.
  ipc.handle(
    'git:commit',
    (e, payload: { cwd?: unknown; summary?: unknown; description?: unknown; amend?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.summary)) return INVALID_PATH;
      const args =
        payload.amend === true
          ? ['commit', '--amend', '-m', payload.summary]
          : ['commit', '-m', payload.summary];
      if (isNonEmptyStr(payload.description)) args.push('-m', payload.description);
      return mutate(
        payload.cwd,
        args,
        payload.amend === true ? 'Could not amend' : 'Could not commit',
      );
    },
  );

  ipc.handle('git:cherryPick', (e, payload: { cwd?: unknown; sha?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    return applyCommit('cherry-pick', payload.cwd, payload.sha);
  });

  ipc.handle('git:revert', (e, payload: { cwd?: unknown; sha?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    return applyCommit('revert', payload.cwd, payload.sha);
  });
  ipc.handle('git:reset', (e, payload: { cwd?: unknown; sha?: unknown; mode?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    const mode = payload.mode;
    if (typeof mode !== 'string' || !RESET_MODES.includes(mode as GitResetMode)) {
      return { error: 'Invalid reset mode', code: 'EINVAL' };
    }
    return mutate(payload.cwd, ['reset', `--${mode}`, payload.sha], 'Could not reset');
  });

  // A commit's full message, split - the commit panel's Amend fills its
  // summary and description from HEAD, so an amend keeps the body unless the
  // user edits it.
  ipc.handle('git:commitMessage', async (e, payload: { cwd?: unknown; sha?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    try {
      const r = await runGit(payload.cwd, ['show', '-s', '--format=%s%x00%b', payload.sha]);
      if (r.code !== 0) return gitError(r, 'Could not read the commit message');
      const [subject, body = ''] = r.stdout.split('\0');
      return { subject: subject.trim(), body: body.replace(/\s+$/, '') };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Whether HEAD contains `sha` - the commit menu's Cherry-pick vs Revert
  // when the graph is scoped to a branch whose loaded history lacks HEAD.
  ipc.handle('git:containsCommit', async (e, payload: { cwd?: unknown; sha?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    try {
      const r = await runGit(payload.cwd, ['merge-base', '--is-ancestor', payload.sha, 'HEAD']);
      if (r.code === 0) return { contained: true };
      if (r.code === 1) return { contained: false };
      return gitError(r, 'Could not compare the commit with HEAD');
    } catch (err) {
      return spawnError(err);
    }
  });

  // The two commits a merge request's diff sits between: `head` = the source
  // ref's tip, `base` = where it left the target (`merge-base`) - the same
  // three-dot view the provider shows. Refs are names (`origin/main`,
  // `fix-auth-tokens`), refused when option-shaped; `code: 'ENOREF'` = this
  // clone has not seen one of them (fetch first).
  ipc.handle(
    'git:mergeBase',
    async (e, payload: { cwd?: unknown; base?: unknown; head?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      const refOk = (v: unknown): v is string =>
        isNonEmptyStr(v) && !v.startsWith('-') && !/[\s:^~?*[\\]/.test(v);
      if (!refOk(payload.base) || !refOk(payload.head)) {
        return { error: 'Invalid ref', code: 'EINVAL' };
      }
      try {
        const [headR, baseR] = await Promise.all([
          runGit(payload.cwd, ['rev-parse', '--verify', '--quiet', `${payload.head}^{commit}`]),
          runGit(payload.cwd, ['merge-base', payload.base, payload.head]),
        ]);
        if (headR.code !== 0)
          return { error: `${payload.head} is not in this clone`, code: 'ENOREF' };
        if (baseR.code !== 0) {
          const known = await runGit(payload.cwd, [
            'rev-parse',
            '--verify',
            '--quiet',
            `${payload.base}^{commit}`,
          ]);
          if (known.code !== 0)
            return { error: `${payload.base} is not in this clone`, code: 'ENOREF' };
          return gitError(baseR, 'The branches share no history');
        }
        return { head: headR.stdout.trim(), base: baseR.stdout.trim() };
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  ipc.handle('git:rewordInfo', async (e, payload: { cwd?: unknown; sha?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
    const probe = await probeReword(payload.cwd, payload.sha);
    if ('error' in probe) return probe;
    return { info: probe.info };
  });

  // Rewrite one commit's subject, keeping its body. HEAD is a plain
  // `commit --amend --only` (staged changes stay staged and out of the commit);
  // anything older is a scripted non-interactive `rebase -i`: a one-shot
  // GIT_SEQUENCE_EDITOR flips the todo's `pick` to `reword` and GIT_EDITOR
  // supplies the message. Descendants replay their own patches onto their own
  // pre-images, so the rebase cannot conflict; --autostash carries a dirty
  // worktree/index across it.
  ipc.handle(
    'git:reword',
    async (e, payload: { cwd?: unknown; sha?: unknown; subject?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isSha(payload?.sha)) return INVALID_PATH;
      if (!isNonEmptyStr(payload?.subject)) return { error: 'Message is required', code: 'EINVAL' };
      const cwd = payload.cwd;
      const subject = payload.subject.replace(/\s*\n\s*/g, ' ').trim();
      if (!subject) return { error: 'Message is required', code: 'EINVAL' };
      const probe = await probeReword(cwd, payload.sha);
      if ('error' in probe) return probe;
      if (probe.info.reason) return { error: REWORD_BLOCKED[probe.info.reason], code: 'EREWORD' };
      try {
        const body = await runGit(cwd, ['show', '-s', '--format=%b', payload.sha]);
        if (body.code !== 0) return gitError(body, 'Could not read the commit message');
        const trimmedBody = body.stdout.replace(/\s+$/, '');
        const message = trimmedBody ? `${subject}\n\n${trimmedBody}` : subject;
        // The rewrite gives the commit a new sha; it is returned so the
        // renderer can move its selection onto it - the old sha is no longer
        // in the graph, and the detail pane kept showing the old subject.
        const newShaAt = async (rev: string): Promise<string | undefined> => {
          const r = await runGit(cwd, ['rev-parse', rev]);
          return r.code === 0 ? r.stdout.trim() : undefined;
        };
        if (probe.info.isHead) {
          const r = await mutate(
            cwd,
            ['commit', '--amend', '--only', '-m', message],
            'Could not reword the commit',
          );
          if ('error' in r) return r;
          return { ok: true, sha: await newShaAt('HEAD') };
        }
        // A reword rebase keeps the commit count, so the rewritten commit sits
        // as many steps below the new HEAD as the old one sat below the old.
        const above = await runGit(cwd, ['rev-list', '--count', `${payload.sha}..HEAD`]);
        const depth = above.code === 0 ? Number.parseInt(above.stdout.trim(), 10) : Number.NaN;
        const short = await runGit(cwd, ['rev-parse', '--short', payload.sha]);
        if (short.code !== 0) return gitError(short, 'Could not reword the commit');
        const abbrev = short.stdout.trim();
        // The editor shims live in the temp dir of the machine git runs on -
        // a space-free path, since git shell-splits these variables (same
        // reasoning as integrations.ts). On a remote host that is the host's
        // `/tmp`, and its paths are POSIX whatever this machine is.
        const rt = runtimeFor(cwd);
        const remote = !!rt.remote;
        const quote = (p: string): string =>
          remote ? `'${p.replace(/'/g, `'\\''`)}'` : shellCommandPath(p);
        const dir = remote
          ? await rt.fs.mkdtemp('/tmp/double0-reword-')
          : await mkdtemp(join(tmpdir(), 'double0-reword-'));
        const tmpFs = remote ? rt.fs : { writeFile, rm };
        try {
          const msgFile = remote ? `${dir}/message` : join(dir, 'message');
          const seqEditor = remote ? `${dir}/seq.sh` : join(dir, 'seq.sh');
          const msgEditor = remote ? `${dir}/msg.sh` : join(dir, 'msg.sh');
          await tmpFs.writeFile(msgFile, message, { mode: 0o600 });
          await tmpFs.writeFile(
            seqEditor,
            `#!/bin/sh\nsed -i.bak -e "s/^pick ${abbrev} /reword ${abbrev} /" "$1"\n`,
            { mode: 0o700 },
          );
          await tmpFs.writeFile(
            msgEditor,
            `#!/bin/sh\ncat "${remote ? msgFile : shellPath(msgFile)}" > "$1"\n`,
            { mode: 0o700 },
          );
          const target = probe.parents.length === 0 ? '--root' : `${payload.sha}^`;
          const r = await runGit(cwd, ['rebase', '-i', '--autostash', target], {
            timeoutMs: 120_000,
            env: {
              GIT_SEQUENCE_EDITOR: quote(seqEditor),
              GIT_EDITOR: quote(msgEditor),
            },
          });
          if (r.code !== 0) {
            await runGit(cwd, ['rebase', '--abort']).catch(() => {});
            return gitError(r, 'Could not reword the commit');
          }
          return {
            ok: true,
            sha: Number.isFinite(depth) ? await newShaAt(`HEAD~${depth}`) : undefined,
          };
        } finally {
          tmpFs.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  // `force: true` = `--force-with-lease`: after an amend or a reset the branch
  // no longer contains its upstream, and a plain push is refused. The lease
  // still refuses when someone else pushed in the meantime.
  ipc.handle('git:push', async (e, payload: { cwd?: unknown; force?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    try {
      const args = payload.force === true ? ['push', '--force-with-lease'] : ['push'];
      const r = await runGit(payload.cwd, args, { timeoutMs: 120_000 });
      if (r.code === 0) return { ok: true };
      // First push of a new branch: no silent `push -u origin HEAD` - the
      // renderer prompts for the remote/branch (git:pushSetUpstream).
      if (/no upstream branch|set-upstream/i.test(r.stderr)) {
        return { ...gitError(r, 'Could not push'), code: 'ENOUPSTREAM' };
      }
      // The branch no longer contains its upstream (amended, reset) - the
      // renderer offers a force push instead of git's fetch-first advice.
      if (
        payload.force !== true &&
        /\[rejected\].*\((non-fast-forward|fetch first)\)/i.test(r.stderr)
      ) {
        return { ...gitError(r, 'Could not push'), code: 'EREJECTED' };
      }
      return remoteGitError(payload.cwd, r, 'Could not push');
    } catch (err) {
      return spawnError(err);
    }
  });

  // First push of a new branch: push HEAD to the chosen remote/branch and
  // record it as the upstream (the Changes graph's push-upstream banner).
  ipc.handle(
    'git:pushSetUpstream',
    async (e, payload: { cwd?: unknown; remote?: unknown; branch?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      if (!isNonEmptyStr(payload.remote) || !isNonEmptyStr(payload.branch)) {
        return { error: 'Remote and branch are required', code: 'EINVAL' };
      }
      const remote = payload.remote.trim();
      const branch = payload.branch.trim();
      if (!remote || remote.startsWith('-') || /\s/.test(remote)) {
        return { error: 'Invalid remote name', code: 'EINVAL' };
      }
      if (!branch || branch.startsWith('-') || /[\s:^~?*[\\]/.test(branch)) {
        return { error: 'Invalid branch name', code: 'EINVAL' };
      }
      // Fully qualified destination, so a branch new to the remote is created
      // rather than rejected as an unqualified refspec.
      const dst = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
      const cwd = payload.cwd;
      try {
        const r = await runGit(cwd, ['push', '--set-upstream', remote, `HEAD:${dst}`], {
          timeoutMs: 120_000,
        });
        if (r.code === 0) return { ok: true };
        // The branch already exists on the remote with commits this one does
        // not have (pushed from elsewhere) - git's own words name neither.
        if (/\[rejected\].*\((non-fast-forward|fetch first)\)/i.test(r.stderr)) {
          return {
            error: `${remote}/${branch} already has commits this branch does not have - merge it in first, then push.`,
            code: 'EREJECTED',
          };
        }
        return remoteGitError(cwd, r, 'Could not push');
      } catch (err) {
        return spawnError(err);
      }
    },
  );

  ipc.handle('git:pull', (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    // --prune like FETCH: without it a branch deleted on the remote keeps its
    // remote-tracking ref, and the REMOTE list shows it until the next fetch.
    const cwd = payload.cwd;
    return runGit(cwd, ['pull', '--prune'], { timeoutMs: 120_000 }).then(
      (r) => (r.code === 0 ? { ok: true as const } : remoteGitError(cwd, r, 'Could not pull')),
      spawnError,
    );
  });

  // Untracked files ride along unless the caller says otherwise (what STASH
  // always did); `keepIndex` leaves the staged work in place as well; an empty
  // message keeps git's own `WIP on <branch>`.
  ipc.handle(
    'git:stashPush',
    (
      e,
      payload: {
        cwd?: unknown;
        message?: unknown;
        includeUntracked?: unknown;
        keepIndex?: unknown;
      },
    ) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      const args = ['stash', 'push'];
      if (payload.includeUntracked !== false) args.push('--include-untracked');
      if (payload.keepIndex === true) args.push('--keep-index');
      const message = typeof payload.message === 'string' ? payload.message.trim() : '';
      if (message) args.push('-m', message);
      return mutate(payload.cwd, args, 'Could not stash');
    },
  );

  // No index = the newest stash (the POP button); an index pops that one.
  ipc.handle('git:stashPop', (e, payload: { cwd?: unknown; index?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    if (payload.index === undefined) {
      return stashRestore(payload.cwd, ['stash', 'pop'], 'Could not pop the stash');
    }
    const ref = stashRef(payload.index);
    if (!ref) return { error: 'Invalid stash', code: 'EINVAL' };
    return stashRestore(payload.cwd, ['stash', 'pop', ref], 'Could not pop the stash');
  });

  ipc.handle('git:stashApply', (e, payload: { cwd?: unknown; index?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const ref = stashRef(payload.index);
    if (!ref) return { error: 'Invalid stash', code: 'EINVAL' };
    return stashRestore(payload.cwd, ['stash', 'apply', ref], 'Could not apply the stash');
  });

  ipc.handle('git:stashDrop', (e, payload: { cwd?: unknown; index?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const ref = stashRef(payload.index);
    if (!ref) return { error: 'Invalid stash', code: 'EINVAL' };
    return mutate(payload.cwd, ['stash', 'drop', ref], 'Could not drop the stash');
  });

  ipc.handle('git:checkout', (e, payload: { cwd?: unknown; ref?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.ref)) return INVALID_PATH;
    const ref = payload.ref.trim();
    // Same discipline as every other ref-taking handler here: refuse an
    // option-shaped ref, and pass `--` so git can never read one as a flag.
    if (!ref || ref.startsWith('-')) return { error: 'Invalid branch name', code: 'EINVAL' };
    return mutate(payload.cwd, ['switch', '--', ref], 'Could not switch branch');
  });

  // A tag on `at` (a commit sha or a branch name; HEAD when omitted). A
  // non-empty message makes it annotated (`-a -m`: git records tagger + date);
  // none makes a lightweight ref. Git validates the name itself
  // (check-ref-format) and refuses an existing one - its message is surfaced
  // verbatim; the renderer's tag-name.ts pre-checks so the dialog can say why.
  ipc.handle(
    'git:createTag',
    (e, payload: { cwd?: unknown; name?: unknown; message?: unknown; at?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd) || !isNonEmptyStr(payload?.name)) return INVALID_PATH;
      const name = payload.name.trim();
      if (!name || name.startsWith('-')) return { error: 'Invalid tag name', code: 'EINVAL' };
      const at = isNonEmptyStr(payload.at) ? payload.at.trim() : null;
      if (at && at.startsWith('-')) return { error: 'Invalid tag target', code: 'EINVAL' };
      // Only a real string counts as a message - an object-shaped payload
      // field must not reach the command line.
      const message = typeof payload.message === 'string' ? payload.message.trim() : '';
      const args = message ? ['tag', '-a', '-m', message, '--', name] : ['tag', '--', name];
      if (at) args.push(at);
      return mutate(payload.cwd, args, 'Could not create the tag');
    },
  );

  // Which tags the remote holds. Git keeps no remote-tracking record for tags
  // (unlike branches), so "pushed" can only be learnt by asking - a network
  // round trip the renderer makes when the Changes tool opens and after
  // fetch/pull/push/tag actions, never on the watcher's refresh. An
  // unreachable remote is an error the renderer reads as "unknown", not as
  // "nothing is pushed".
  ipc.handle('git:remoteTags', async (e, payload: { cwd?: unknown; remote?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const remote = remoteArg(payload.remote);
    if (!remote) return { error: 'Invalid remote name', code: 'EINVAL' };
    try {
      const r = await runGit(payload.cwd, ['ls-remote', '--tags', '--', remote], {
        timeoutMs: 15_000,
      });
      if (r.code !== 0) return gitError(r, 'Could not read the remote’s tags');
      return { tags: parseRemoteTags(r.stdout) };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Drop the remote-tracking refs of branches every remote has deleted - the
  // REMOTE list and the graph's cloud pills read those refs, which otherwise
  // outlive the branch until a fetch/pull (both prune). Asked when the Changes
  // tool opens; brings in no commits, so the graph never shifts under the
  // user. Remotes are pruned independently: one unreachable remote neither
  // blocks the others nor counts as "nothing pruned" for them.
  ipc.handle('git:pruneRemotes', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    try {
      const list = await runGit(cwd, ['remote']);
      if (list.code !== 0) return gitError(list, 'Could not list the remotes');
      const remotes = list.stdout
        .split('\n')
        .map((r) => r.trim())
        .filter((r) => r && !r.startsWith('-'));
      const results = await Promise.all(
        remotes.map((r) =>
          runGit(cwd, ['remote', 'prune', r], { timeoutMs: 15_000, background: true }),
        ),
      );
      const pruned = results.flatMap((r) => (r.code === 0 ? parsePrunedRefs(r.stdout) : []));
      const failed = results.find((r) => r.code !== 0);
      return failed ? { pruned, ...gitError(failed, 'Could not reach the remote') } : { pruned };
    } catch (err) {
      return spawnError(err);
    }
  });

  // Push ONE tag by its full ref: `git push origin v1` is ambiguous when a
  // branch has the same name, and a branch must never be what gets pushed.
  ipc.handle('git:pushTag', (e, payload: { cwd?: unknown; name?: unknown; remote?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const name = tagArg(payload.name);
    if (!name) return { error: 'Invalid tag name', code: 'EINVAL' };
    const remote = remoteArg(payload.remote);
    if (!remote) return { error: 'Invalid remote name', code: 'EINVAL' };
    return mutate(payload.cwd, ['push', remote, `refs/tags/${name}`], 'Could not push the tag', {
      timeoutMs: 120_000,
    });
  });

  // `scope: 'local'` drops the local ref; `'remote'` deletes it on the remote
  // and leaves the local tag alone - the menu offers the two separately.
  ipc.handle(
    'git:deleteTag',
    (e, payload: { cwd?: unknown; name?: unknown; scope?: unknown; remote?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      const name = tagArg(payload.name);
      if (!name) return { error: 'Invalid tag name', code: 'EINVAL' };
      if (payload.scope === 'local') {
        return mutate(payload.cwd, ['tag', '-d', '--', name], 'Could not delete the tag');
      }
      if (payload.scope !== 'remote') return { error: 'Invalid scope', code: 'EINVAL' };
      const remote = remoteArg(payload.remote);
      if (!remote) return { error: 'Invalid remote name', code: 'EINVAL' };
      return mutate(
        payload.cwd,
        ['push', '--delete', remote, `refs/tags/${name}`],
        'Could not delete the tag on the remote',
        { timeoutMs: 120_000 },
      );
    },
  );

  // Delete a branch ON the remote by its full ref (`refs/heads/<name>` - a tag
  // of the same name is never what goes). A successful push also drops the
  // remote-tracking ref, so the REMOTE list updates without a fetch.
  ipc.handle(
    'git:deleteRemoteBranch',
    (e, payload: { cwd?: unknown; remote?: unknown; name?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      const name = branchArg(payload.name);
      if (!name) return { error: 'Invalid branch name', code: 'EINVAL' };
      const remote = remoteArg(payload.remote);
      if (!remote) return { error: 'Invalid remote name', code: 'EINVAL' };
      return mutate(
        payload.cwd,
        ['push', '--delete', remote, `refs/heads/${name}`],
        'Could not delete the branch on the remote',
        { timeoutMs: 120_000 },
      );
    },
  );

  // `git branch -m`: a checked-out branch (here or in another worktree) is
  // renamed in place. The remote keeps the old name.
  ipc.handle('git:renameBranch', (e, payload: { cwd?: unknown; from?: unknown; to?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const from = branchArg(payload.from);
    const to = branchArg(payload.to);
    if (!from || !to) return { error: 'Invalid branch name', code: 'EINVAL' };
    return mutate(payload.cwd, ['branch', '-m', '--', from, to], 'Could not rename the branch');
  });

  // Point a local branch at a remote-tracking branch (`origin/main`), or with
  // `upstream: null` remove the link.
  ipc.handle(
    'git:setUpstream',
    (e, payload: { cwd?: unknown; branch?: unknown; upstream?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
      const branch = branchArg(payload.branch);
      if (!branch) return { error: 'Invalid branch name', code: 'EINVAL' };
      if (payload.upstream === null) {
        return mutate(
          payload.cwd,
          ['branch', '--unset-upstream', '--', branch],
          'Could not unset the upstream',
        );
      }
      const upstream = branchArg(payload.upstream);
      if (!upstream) return { error: 'Invalid upstream', code: 'EINVAL' };
      return mutate(
        payload.cwd,
        ['branch', `--set-upstream-to=${upstream}`, '--', branch],
        'Could not set the upstream',
      );
    },
  );

  // `background`: the Changes tool's quiet fetch - on a remote host it may
  // not prompt for anything; the FETCH button's is a plain run.
  ipc.handle('git:fetch', async (e, payload: { cwd?: unknown; background?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return INVALID_PATH;
    const cwd = payload.cwd;
    try {
      const r = await runGit(cwd, ['fetch', '--all', '--prune'], {
        timeoutMs: 120_000,
        background: payload.background === true,
      });
      return r.code === 0 ? { ok: true } : remoteGitError(cwd, r, 'Could not fetch');
    } catch (err) {
      return spawnError(err);
    }
  });
  return () => {
    for (const channel of CLIENT_CHANNELS) ipc.removeHandler(channel);
  };
}
