import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import {
  GitContext,
  type GitAction,
  type GitActionResult,
  type GitApplyResult,
  type ChangesOpenDiff,
  type GitContextValue,
  type GitDiffResult,
  type GitMergeResult,
} from './git-context';
import type {
  CommitAvatars,
  GitCommit,
  GitLog,
  GitRefs,
  GitRemoteTag,
  GitStatus,
} from '@renderer/lib/git/types';
import { onWorktreeRevealRequest, takeWorktreeReveal } from '@renderer/lib/worktree-reveal';
import { GitContext as GitStatusContext, type GitStatusValue } from '@renderer/lib/git/context';
import { isWithin } from '@renderer/lib/path-within';

const NOT_A_REPO: GitStatus = {
  repo: false,
  branch: null,
  detached: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  files: [],
  userName: null,
  userEmail: null,
  mergeMsg: null,
  operation: null,
  headPushed: false,
};

/** First log window. Scrolling the graph to its bottom doubles the window
 * (extendLog) until the whole scoped history is loaded. */
const LOG_WINDOW_START = 300;
/** Growth ceiling - keeps a runaway scroll from asking git for output beyond
 * the bridge's 32MB stdout cap. */
const LOG_WINDOW_MAX = 100_000;
/** How often the open Changes tool fetches in the background, so PULL's count
 * and the graph's remote branches move without a click. */
export const AUTO_FETCH_MS = 3 * 60_000;

/**
 * Holds one workspace view's git state (status / refs / log) and the action
 * surface over the IPC bridge. Mounted per session view but inert unless that
 * view is the active one (`active`) - hidden sessions don't poll. Status loads
 * whenever a project repo is in reach (it feeds the rail badge); the heavier
 * refs + history only load while the Changes overlay is open.
 *
 * Freshness: re-reads on `git:changed` (commits/stages/checkouts from any
 * terminal - the provider holds its own ref-counted watch on the repo's git
 * dir) and on `fs:changed` for the project root (worktree edits; that watch is
 * owned by WorkspaceSurface, the events reach the whole window).
 */
export function GitProvider({
  cwd,
  projectId = null,
  active,
  changesOpen,
  children,
}: {
  /** Project root; null = no project, undefined = project still resolving. */
  cwd: string | null | undefined;
  /** The project the workspace shows - for integration scope lookups. */
  projectId?: string | null;
  /** Only the visible session's provider talks to git. */
  active: boolean;
  changesOpen: boolean;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [refs, setRefs] = useState<GitRefs | null>(null);
  const [log, setLog] = useState<GitLog | null>(null);
  // The last log handed to setLog, serialised - see the history load below.
  const logKeyRef = useRef<string | null>(null);
  const [logTotal, setLogTotal] = useState<number | null>(null);
  const [avatars, setAvatars] = useState<CommitAvatars | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<GitAction | null>(null);
  // The graph's branch scope (solo view); null = all branches.
  const [graphRef, setGraphRefRaw] = useState<string | null>(null);
  // The commit the Changes view has selected; lives here (not in the view) so
  // a rail tab switch - which unmounts the view - doesn't drop it.
  const [selectedCommit, setSelectedCommit] = useState<GitCommit | null>(null);
  // The file the Changes view has open, kept for the same reason.
  const [openDiff, setOpenDiff] = useState<ChangesOpenDiff | null>(null);
  // How much history the log loads; grows when the graph scrolls to its end.
  const [logLimit, setLogLimit] = useState(LOG_WINDOW_START);
  // A pending "scroll the graph to this commit" request (tag click).
  const [reveal, setReveal] = useState<{ sha: string } | null>(null);
  // Which tags the remote holds (name + commit); null = not read yet or the
  // remote could not be reached - "unknown", never "nothing is pushed". The
  // tick re-asks after the actions that can change the answer.
  const [remoteTags, setRemoteTags] = useState<GitRemoteTag[] | null>(null);
  const [remoteTagsTick, setRemoteTagsTick] = useState(0);
  // First push of a branch with no upstream: PUSH opens this prompt (the
  // graph's banner) asking which remote/branch to push to, instead of
  // assuming `origin HEAD`.
  const [pushPrompt, setPushPrompt] = useState<{ branch: string } | null>(null);
  // Branches amended or reset here since their last push / pull - the only
  // case a rejected push is offered as a force push (see push()).
  const rewritten = useRef(new Set<string>());
  // A request (from the dock's branch-drop merge, a conflicting cherry-pick,
  // revert or stash restore) to open the merge view for the first conflicted
  // file; changes-view.tsx consumes the bump.
  const [mergeViewNonce, setMergeViewNonce] = useState(0);
  const requestMergeView = useCallback(() => setMergeViewNonce((n) => n + 1), []);

  // Re-scoping resets the window and drops the stale count - bundled into the
  // setter (not a graphRef effect) so revealCommit's fallback can re-scope and
  // grow the window in one render without the reset clobbering it.
  const setGraphRef = useCallback((ref: string | null) => {
    setGraphRefRaw(ref);
    setLogTotal(null);
    setLogLimit(LOG_WINDOW_START);
  }, []);
  // Two refresh scopes (see git.ts GitChangeKind): worktree edits and index
  // churn only move the status; refs + history re-read only when a commit /
  // checkout / fetch could actually have changed them. Re-walking a big repo's
  // history on every file save is what made the tool feel slow.
  const [statusTick, setStatusTick] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);

  // The checkout the Changes tool is pointed at. It defaults to the session's
  // own folder; picking a row in the WORKTREES section aims every git read and
  // action at another checkout of the same repo instead - browsing it the way a
  // standalone git client would, without moving the session, its terminals or
  // its files anywhere. Stored together with the folder it was picked from, so a
  // session switch drops it in the same render rather than one frame later.
  const [picked, setPicked] = useState<{ base: string; path: string } | null>(null);

  const sessionRoot = typeof cwd === 'string' && cwd ? cwd : null;
  const root = picked && picked.base === sessionRoot ? picked.path : sessionRoot;
  const canLoad = active && root != null && !!window.api?.git;

  const setWorktree = useCallback(
    (path: string | null) => {
      setPicked(path && sessionRoot ? { base: sessionRoot, path } : null);
    },
    [sessionRoot],
  );

  // Closing the overlay hands the workspace back to the session. The surfaces
  // behind it - the explorer's git decorations, the editor gutters, the session
  // changes drawer - read this same root, so a pick must not outlive the tool
  // that made it and leave them answering for a checkout nobody is looking at.
  useEffect(() => {
    if (!changesOpen) setPicked(null);
  }, [changesOpen]);

  const refresh = useCallback(() => {
    setStatusTick((t) => t + 1);
    setHistoryTick((t) => t + 1);
  }, []);

  // Drop stale state immediately when the repo we're looking at changes.
  useEffect(() => {
    setStatus(null);
    setRefs(null);
    setLog(null);
    logKeyRef.current = null;
    setLogTotal(null);
    setAvatars(null);
    setError(null);
    setGraphRefRaw(null);
    setSelectedCommit(null);
    setOpenDiff(null);
    setLogLimit(LOG_WINDOW_START);
    setReveal(null);
    setPushPrompt(null);
    setRemoteTags(null);
    rewritten.current.clear();
  }, [root]);

  // The prompt is only meaningful while its branch is current and still has no
  // upstream - a checkout in a terminal, or a push done elsewhere, dismisses it.
  useEffect(() => {
    if (!pushPrompt || status == null) return;
    const stillApplies =
      status.repo && status.branch === pushPrompt.branch && status.upstream == null;
    if (!stillApplies) setPushPrompt(null);
  }, [status, pushPrompt]);

  // The graph scrolled to its bottom: double the window (a reload with a
  // bigger --max-count - stateless, so a concurrent refresh can't desync it).
  // No-op while the previous growth is still in flight, and once everything
  // the scope can reach is already loaded.
  const extendLog = useCallback(() => {
    const loaded = log?.commits.length ?? 0;
    setLogLimit((limit) => {
      if (loaded < limit) return limit;
      return Math.min(limit * 2, LOG_WINDOW_MAX);
    });
  }, [log]);

  // A tag (or any ref) was clicked in the dock: resolve its commit, make sure
  // the log window reaches its row, and leave a reveal request the graph
  // consumes (scroll + select) once that commit is mounted. A commit that a
  // soloed branch can't reach falls back to the all-branches scope.
  const revealCommit = useCallback(
    async (target: string, selectSha?: string): Promise<void> => {
      if (!root || !window.api?.git) return;
      let scope = graphRef;
      let r = await window.api.git.locate(root, target, { ref: scope });
      if (r.index === -1 && scope != null) {
        scope = null;
        r = await window.api.git.locate(root, target, { ref: null });
      }
      if (r.error || !r.sha || r.index == null || r.index < 0) {
        setError(r.error ?? `“${target}” isn't reachable from any branch`);
        return;
      }
      const needed = r.index + 1;
      if (needed > LOG_WINDOW_MAX) {
        setError(`“${target}” is too deep in the history to scroll to`);
        return;
      }
      if (scope !== graphRef) {
        setGraphRefRaw(scope);
        setLogTotal(null);
      }
      setLogLimit((limit) => (limit >= needed ? limit : needed + 100));
      setReveal({ sha: selectSha ?? r.sha });
    },
    [root, graphRef],
  );
  const ackReveal = useCallback(() => setReveal(null), []);

  // The sidebar's worktree icon files a reveal request for a session folder
  // (see lib/worktree-reveal.ts); the tick makes the consume effect below
  // re-run even when nothing else re-renders (icon clicked while Changes is
  // already open on the same session).
  const [revealRequestTick, setRevealRequestTick] = useState(0);
  useEffect(() => onWorktreeRevealRequest(() => setRevealRequestTick((t) => t + 1)), []);

  // Consume it once this provider is the visible one for the requested folder
  // and the overlay is up: select the worktree's checked-out branch in the
  // graph. Needs the status (the branch name comes from there - a detached
  // HEAD has nothing to reveal); revealCommit grows the log to the branch head
  // and the graph scrolls to + selects it when the row mounts.
  useEffect(() => {
    if (!active || !changesOpen || !root) return;
    if (!status?.repo || !status.branch) return;
    if (!takeWorktreeReveal(root)) return;
    void revealCommit(status.branch);
  }, [active, changesOpen, root, status, revealCommit, revealRequestTick]);

  // A soloed branch that disappears (deleted here or in a terminal) falls back
  // to the all-branches view instead of a dead scope.
  useEffect(() => {
    if (graphRef && refs?.repo && !refs.branches.some((b) => b.name === graphRef)) {
      setGraphRef(null);
    }
  }, [refs, graphRef, setGraphRef]);

  // Working-tree + branch status: cheap, loads whenever the repo is reachable
  // (the rail's Changes badge wants it even with the overlay closed).
  useEffect(() => {
    if (!canLoad || !root) return;
    let live = true;
    void window.api.git.status(root).then((r) => {
      if (!live) return;
      if (r.status) setStatus(r.status);
      else if (r.error) {
        // Not-a-repo resolves as `status.repo:false`; an error here is git
        // itself failing (missing binary, unreadable dir) - surface it.
        setStatus(NOT_A_REPO);
        setError(r.error);
      }
    });
    return () => {
      live = false;
    };
  }, [canLoad, root, statusTick]);

  // The watcher is the only other trigger, and a missed event left the file
  // list on a pre-commit snapshot for minutes while the graph (re-read on open)
  // already showed the commit (2026-09-29). Re-read the status whenever the
  // tool opens or the window comes back into focus - both are moments the user
  // is about to look at it.
  const wasOpen = useRef(changesOpen);
  useEffect(() => {
    if (changesOpen && !wasOpen.current) setStatusTick((t) => t + 1);
    wasOpen.current = changesOpen;
  }, [changesOpen]);
  useEffect(() => {
    if (!canLoad) return;
    const onFocus = (): void => setStatusTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [canLoad]);

  // Refs + history: heavier, only while the Changes overlay is up. Kept (not
  // cleared) when the overlay closes so reopening is instant; the next refresh
  // replaces them. The log honors the graph's branch scope. Two follow-ups
  // load after the main payload has rendered, because both can be slow graph
  // walks on big repos: per-branch ahead/behind (merged into `refs`) and the
  // full history count.
  useEffect(() => {
    if (!canLoad || !root || !changesOpen) return;
    let live = true;
    if (refs == null && log == null) setLoadingHistory(true);
    void Promise.all([
      window.api.git.refs(root),
      window.api.git.log(root, { ref: graphRef, limit: logLimit }),
    ]).then(([r, l]) => {
      if (!live) return;
      if (r.refs) setRefs(r.refs);
      if (l.log) {
        // A history refresh that found nothing new (a fetch with no commits, a
        // ref event that left this log alone) keeps the same object, so the
        // graph doesn't re-lay out every lane for an identical list.
        const key = JSON.stringify(l.log);
        if (key !== logKeyRef.current) {
          logKeyRef.current = key;
          setLog(l.log);
        }
      }
      setLoadingHistory(false);
      if (r.refs?.repo) {
        void window.api.git.refsTrack(root).then((t) => {
          const track = t.track;
          if (!live || !track) return;
          setRefs((prev) =>
            prev && prev.repo
              ? {
                  ...prev,
                  branches: prev.branches.map((b) =>
                    track[b.name] ? { ...b, ...track[b.name] } : b,
                  ),
                }
              : prev,
          );
        });
      }
      if (l.log?.repo) {
        void window.api.git.logTotal(root, { ref: graphRef }).then((t) => {
          if (live && typeof t.total === 'number') setLogTotal(t.total);
        });
      }
    });
    return () => {
      live = false;
    };
    // `refs`/`log` deliberately not deps: they'd re-trigger the load they set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canLoad, root, changesOpen, graphRef, logLimit, historyTick]);

  // The remote tag actions target: origin when it exists, else the first
  // remote (a repo with none has nothing to push to or read from).
  const tagRemote = useMemo(() => {
    if (!refs?.repo || refs.remotes.length === 0) return null;
    return refs.remotes.some((r) => r.name === 'origin') ? 'origin' : refs.remotes[0].name;
  }, [refs]);

  const resolvePushRemote = useCallback(async (): Promise<string | null> => {
    if (tagRemote) return tagRemote;
    if (!root) return null;
    const r = await window.api.git.refs(root);
    if (!r.refs?.repo || r.refs.remotes.length === 0) return null;
    return r.refs.remotes.some((x) => x.name === 'origin') ? 'origin' : r.refs.remotes[0].name;
  }, [tagRemote, root]);

  // Which tags are on that remote - a network round trip (git keeps no
  // remote-tracking record for tags), so it is asked when the tool opens and
  // after fetch/pull/push/tag actions (the tick), never on the watcher's
  // refresh. Unreachable → null, so the pills show no cloud rather than a
  // wrong one.
  useEffect(() => {
    if (!canLoad || !root || !changesOpen || !tagRemote) return;
    let live = true;
    void window.api.git.remoteTags(root, tagRemote).then((r) => {
      if (live) setRemoteTags(r.tags ?? null);
    });
    return () => {
      live = false;
    };
  }, [canLoad, root, changesOpen, tagRemote, remoteTagsTick]);

  // Branches deleted on a remote keep their remote-tracking refs until a
  // fetch/pull prunes them, so a repo that is only looked at listed them in
  // REMOTE for good. Prune once each time the tool opens (fetch/pull prune on
  // their own); re-read the refs only when something was removed. An
  // unreachable remote leaves the list as it was, silently.
  useEffect(() => {
    if (!canLoad || !root || !changesOpen) return;
    let live = true;
    void window.api.git.pruneRemotes(root).then((r) => {
      if (live && r.pruned && r.pruned.length > 0) refresh();
    });
    return () => {
      live = false;
    };
  }, [canLoad, root, changesOpen, refresh]);

  // Author avatars from the hosting integration, for the graph. Loaded with the
  // history; main caches per repo (TTL), so the repeated asks are cheap. Also
  // re-asked when an account is connected or its `git` tick flips - main drops
  // its cache on the same event.
  useEffect(() => {
    if (!canLoad || !root || !changesOpen || !window.api?.integrations) return;
    const integrations = window.api.integrations;
    let live = true;
    const load = (): void => {
      void integrations.commitAvatars(root).then((r) => {
        // A failed lookup (offline, API refused) answers with empty maps -
        // keep the pictures already on screen rather than blanking the graph.
        if (live && r.avatars && r.ok !== false) setAvatars(r.avatars);
      });
    };
    load();
    const off = integrations.onChanged?.(load);
    return () => {
      live = false;
      off?.();
    };
  }, [canLoad, root, changesOpen, historyTick]);

  // Main refuses to watch a folder that is not a repo, so one that becomes a
  // repo (a clone into it) is watched again once its status says so - keyed
  // on "not a repo" so a plain checkout's first status load re-runs nothing.
  const notRepo = status?.repo === false;
  // Watch the repo's git dir + listen for project-root file changes; either
  // schedules a debounced refresh scoped to what actually moved: worktree
  // edits and index churn re-read the status only, while commits / checkouts /
  // fetches (git dir 'history' events) re-read refs + log too. The fs watch
  // itself belongs to WorkspaceSurface - its events arrive window-wide, we
  // just filter by root.
  useEffect(() => {
    if (!canLoad || !root) return;
    const git = window.api.git;
    void git.watch(root); // fails quietly when not a repo
    const timer = { current: null as ReturnType<typeof setTimeout> | null };
    const pending = { current: null as 'status' | 'history' | null };
    const refreshSoon = (kind: 'status' | 'history'): void => {
      // Coalesce a burst into one refresh at its widest scope.
      if (pending.current !== 'history') pending.current = kind;
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        const scope = pending.current ?? 'history';
        pending.current = null;
        setStatusTick((t) => t + 1);
        if (scope === 'history') setHistoryTick((t) => t + 1);
      }, 250);
    };
    const offGit = git.onChanged((r, kind) => {
      if (r === root) refreshSoon(kind);
    });
    const offFs = window.api.fs?.onChanged((r, paths) => {
      if (r === root) {
        refreshSoon('status');
        return;
      }
      // The surface watches the view's folder - in a folder-of-repos view the
      // parent of the picked repo. An ancestor's event counts only for an edit
      // inside this repo (never a sibling stack's); one naming no paths is an
      // unknown change and counts too.
      if (!isWithin(root, r)) return;
      if (paths.length === 0 || paths.some((p) => isWithin(p, root))) refreshSoon('status');
    });
    return () => {
      if (timer.current) clearTimeout(timer.current);
      offGit();
      offFs?.();
      void git.unwatch(root);
    };
  }, [canLoad, root, notRepo]);

  // One mutating action at a time: every button routes through here, errors
  // surface in the UI, and any outcome re-reads the repo state. The in-flight
  // gate is a ref (not read from state in an updater) so StrictMode's
  // double-invoked updaters can't fire an action twice. Resolves with the
  // outcome so callers can chain (e.g. delete-unmerged → confirm → force).
  const busyRef = useRef<GitAction | null>(null);
  // The background fetch in flight (see the auto-fetch effect below). An
  // action waits for it first: a pull racing a fetch fails on git's ref locks.
  const autoFetch = useRef<Promise<unknown> | null>(null);
  const run = useCallback(
    async (
      kind: GitAction,
      fn: (root: string) => Promise<{ ok?: true; error?: string }>,
    ): Promise<GitActionResult> => {
      if (!root || !window.api?.git || busyRef.current) {
        return { ok: false, error: null }; // not runnable right now - nothing to report
      }
      busyRef.current = kind;
      setBusy(kind);
      try {
        if (autoFetch.current) await autoFetch.current;
        const r = await fn(root);
        setError(r.error ?? null);
        return { ok: !r.error, error: r.error ?? null };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'git failed';
        setError(message);
        return { ok: false, error: message };
      } finally {
        busyRef.current = null;
        setBusy(null);
        refresh();
        // The remote's tag list can only change through these - re-ask once.
        if (kind === 'fetch' || kind === 'pull' || kind === 'push' || kind === 'tag') {
          setRemoteTagsTick((t) => t + 1);
        }
      }
    },
    [root, refresh],
  );

  // Background fetch while the tool is open: once on open, then every
  // AUTO_FETCH_MS. Quiet on purpose - no busy spinner, no error banner (an
  // offline laptop is not news), and never while an action runs. The moved
  // remote refs reach the UI through the git-dir watcher like any fetch (a
  // 'history' event: refs, graph and the status's behind count re-read).
  // Skipped while the window is hidden.
  useEffect(() => {
    if (!canLoad || !root || !changesOpen) return;
    const tick = (): void => {
      if (busyRef.current || autoFetch.current || document.hidden) return;
      // `background`: on a remote host it runs with nothing that may prompt.
      const p = window.api.git
        .fetch(root, { background: true })
        .catch(() => undefined)
        .finally(() => {
          if (autoFetch.current === p) autoFetch.current = null;
        });
      autoFetch.current = p;
    };
    tick();
    const timer = setInterval(tick, AUTO_FETCH_MS);
    return () => clearInterval(timer);
  }, [canLoad, root, changesOpen]);

  // run() only reports ok/error; the merge outcome (conflicts/up-to-date and
  // git's prepared message) is captured from the IPC result on the side.
  const merge = useCallback(
    async (branch: string): Promise<GitMergeResult> => {
      let outcome: { conflicts?: boolean; upToDate?: boolean; message?: string | null } = {};
      const r = await run('merge', async (root) => {
        const res = await window.api.git.merge(root, branch);
        outcome = res;
        return res;
      });
      return {
        ...r,
        conflicts: outcome.conflicts ?? false,
        upToDate: outcome.upToDate ?? false,
        message: outcome.message ?? null,
      };
    },
    [run],
  );

  // Pushing a branch that has no upstream opens the remote/branch prompt
  // instead (unless the repo has no remotes at all - let git's own error
  // explain that). The post-push ENOUPSTREAM check covers a stale status.
  const push = useCallback(async (): Promise<GitActionResult> => {
    const branch = status?.repo ? status.branch : null;
    const noRemotes = refs != null && refs.repo && refs.remotes.length === 0;
    if (branch && status?.upstream == null && !noRemotes) {
      setPushPrompt({ branch });
      return { ok: false, error: null };
    }
    let code: string | undefined;
    const r = await run('push', async (root) => {
      const res = await window.api.git.push(root);
      code = res.code;
      return res;
    });
    if (!r.ok && code === 'ENOUPSTREAM' && branch) {
      setError(null);
      setPushPrompt({ branch });
      return { ok: false, error: null };
    }
    // Rejected: the upstream has commits this branch does not. Only an amend
    // or a reset made HERE on this branch explains that as "you rewrote it" -
    // then the force push is offered. Otherwise someone else pushed: forcing
    // would drop their commits (`--force-with-lease` passes once a fetch has
    // seen them), so the answer is to pull first.
    if (!r.ok && code === 'EREJECTED' && branch) {
      const target = status?.upstream ?? 'the remote';
      if (!rewritten.current.has(branch)) {
        const message = `${target} has commits ${branch} does not have - pull first, then push.`;
        setError(message);
        return { ok: false, error: message };
      }
      const force = await confirmDialog({
        title: `Force push ${branch}?`,
        description:
          `You amended or reset ${branch} here, so ${target} has commits it no longer contains. ` +
          `Force pushing replaces ${target} with your branch: commits there that are not on it are dropped - ` +
          'including any a teammate pushed.',
        confirmLabel: 'Force push',
        destructive: true,
      });
      if (!force) return r;
      const forced = await run('push', (root) => window.api.git.push(root, { force: true }));
      if (forced.ok) rewritten.current.delete(branch);
      return forced;
    }
    if (r.ok && branch) rewritten.current.delete(branch);
    return r;
  }, [run, status, refs]);

  const confirmPushUpstream = useCallback(
    async (remote: string, branch: string): Promise<GitActionResult> => {
      const r = await run('push', (root) => window.api.git.pushSetUpstream(root, remote, branch));
      // Failures keep the prompt open (the error shows in the dock) so the
      // user can correct the remote/branch and retry.
      if (r.ok) setPushPrompt(null);
      return r;
    },
    [run],
  );

  const cancelPushPrompt = useCallback(() => setPushPrompt(null), []);

  // Committing lands a new HEAD: leave a reveal request so the graph scrolls
  // to and selects the new commit once the refreshed log carries its row.
  const commit = useCallback(
    async (
      summary: string,
      description: string,
      opts?: { amend?: boolean },
    ): Promise<GitActionResult> => {
      const r = await run('commit', (root) =>
        window.api.git.commit(root, summary, description || undefined, opts),
      );
      if (r.ok && opts?.amend && status?.branch) rewritten.current.add(status.branch);
      if (r.ok) void revealCommit('HEAD');
      return r;
    },
    [run, revealCommit, status],
  );

  // Cherry-pick / revert / stash restore: run() reports ok/error; whether it
  // stopped on conflicts rides on the side (like merge). A stop opens the
  // merge view on the first conflicted file; a clean pick or revert lands a
  // new HEAD, revealed like a commit.
  const applying = useCallback(
    async (
      kind: GitAction,
      fn: (root: string) => Promise<{ ok?: true; conflicts?: boolean; error?: string }>,
      revealHead: boolean,
    ): Promise<GitApplyResult> => {
      let conflicts = false;
      const r = await run(kind, async (root) => {
        const res = await fn(root);
        conflicts = res.conflicts === true;
        return res;
      });
      if (r.ok && conflicts) setMergeViewNonce((n) => n + 1);
      else if (r.ok && revealHead) void revealCommit('HEAD');
      return { ...r, conflicts };
    },
    [run, revealCommit],
  );

  // A new tag: once git has it, reveal its commit - scrolled to and selected -
  // so the pill lands on a row the user is looking at, even when the tagged
  // branch tip (dock menu) was off screen. `name` resolves through git:locate
  // like a dock tag-row click does.
  const pushTag = useCallback(
    (name: string): Promise<GitActionResult> =>
      run('tag', (root) => window.api.git.pushTag(root, name, tagRemote ?? undefined)),
    [run, tagRemote],
  );

  // The dialog's "Push to origin" tick pushes right after creating. The push
  // is its own run(): a failure there reports as usual and the tag stays
  // local (its menu can push it later); the commit is revealed either way.
  const createTag = useCallback(
    async (
      name: string,
      message: string | null,
      at?: string,
      push = false,
    ): Promise<GitActionResult> => {
      const r = await run('tag', (root) =>
        window.api.git.createTag(root, name, message ?? undefined, at),
      );
      if (!r.ok) return r;
      if (push && tagRemote) await pushTag(name);
      void revealCommit(name);
      return r;
    },
    [run, revealCommit, pushTag, tagRemote],
  );
  const deleteTag = useCallback(
    (name: string, scope: 'local' | 'remote'): Promise<GitActionResult> =>
      run('tag', (root) => window.api.git.deleteTag(root, name, scope, tagRemote ?? undefined)),
    [run, tagRemote],
  );

  const loadDiff = useCallback(
    async (path: string, opts: { staged?: boolean; untracked?: boolean; head?: boolean }) => {
      if (!root || !window.api?.git) return { error: 'No repository' } satisfies GitDiffResult;
      const r = await window.api.git.diff(root, path, opts);
      return { diff: r.diff, binary: r.binary, error: r.error } satisfies GitDiffResult;
    },
    [root],
  );

  const loadNumstat = useCallback(async () => {
    if (!root || !window.api?.git) return { error: 'No repository' };
    const r = await window.api.git.numstat(root);
    return { entries: r.entries, error: r.error };
  }, [root]);

  const loadCommitDiff = useCallback(
    async (path: string, sha: string, parent: string | null) => {
      if (!root || !window.api?.git) return { error: 'No repository' } satisfies GitDiffResult;
      const r = await window.api.git.diff(root, path, { sha, parent });
      return { diff: r.diff, binary: r.binary, error: r.error } satisfies GitDiffResult;
    },
    [root],
  );

  const loadCommitFiles = useCallback(
    async (sha: string, parent: string | null) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      const r = await window.api.git.commitFiles(root, sha, parent);
      return { files: r.files, error: r.error };
    },
    [root],
  );

  const loadMergeBase = useCallback(
    async (base: string, head: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      return window.api.git.mergeBase(root, base, head);
    },
    [root],
  );

  const commitInHead = useCallback(
    async (sha: string): Promise<boolean | null> => {
      if (!root || !window.api?.git) return null;
      const r = await window.api.git.containsCommit(root, sha);
      return typeof r.contained === 'boolean' ? r.contained : null;
    },
    [root],
  );

  const loadCommitMessage = useCallback(
    async (sha: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      return window.api.git.commitMessage(root, sha);
    },
    [root],
  );

  const loadRewordInfo = useCallback(
    async (sha: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      const r = await window.api.git.rewordInfo(root, sha);
      return { info: r.info, error: r.error };
    },
    [root],
  );

  const loadFileBase = useCallback(
    async (path: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      const r = await window.api.git.show(root, path);
      return { content: r.content, binary: r.binary, error: r.error };
    },
    [root],
  );

  const loadBlobBytes = useCallback(
    async (spec: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      return window.api.git.showBinary(root, spec);
    },
    [root],
  );

  const loadConflict = useCallback(
    async (path: string) => {
      if (!root || !window.api?.git) return { error: 'No repository' };
      const r = await window.api.git.conflict(root, path);
      return { conflict: r.conflict, binary: r.binary, error: r.error };
    },
    [root],
  );

  const value = useMemo<GitContextValue>(
    () => ({
      cwd: root,
      projectId,
      setWorktree,
      status,
      refs,
      log,
      logTotal,
      extendLog,
      reveal,
      revealCommit,
      ackReveal,
      avatars,
      graphRef,
      setGraphRef,
      selectedCommit,
      setSelectedCommit,
      openDiff,
      setOpenDiff,
      loadingHistory,
      error,
      clearError: () => setError(null),
      busy,
      refresh,
      loadDiff,
      loadNumstat,
      loadCommitDiff,
      loadCommitFiles,
      loadFileBase,
      loadBlobBytes,
      loadConflict,
      resolveConflict: (path, content) =>
        run('resolve', (r) => window.api.git.resolve(r, path, content)),
      merge,
      commitMerge: async () => {
        const r = await run('commit', (root) => window.api.git.commitMerge(root));
        // The merge commit is the new HEAD: select it, like a commit does.
        if (r.ok) void revealCommit('HEAD');
        return r;
      },
      abortMerge: () => run('merge', (r) => window.api.git.abortMerge(r)),
      mergeViewNonce,
      requestMergeView,
      fetchRemote: () => run('fetch', (r) => window.api.git.fetch(r)),
      push,
      pushPrompt,
      confirmPushUpstream,
      cancelPushPrompt,
      pull: async () => {
        const r = await run('pull', (root) => window.api.git.pull(root));
        // Pulled: the branch contains its upstream again.
        if (r.ok && status?.branch) rewritten.current.delete(status.branch);
        // Select the newest commit the pull landed, like a commit does.
        if (r.ok) void revealCommit('HEAD');
        return r;
      },
      stashPush: (opts) => run('stash', (r) => window.api.git.stashPush(r, opts)),
      stashPop: (index) => applying('pop', (r) => window.api.git.stashPop(r, index), false),
      stashApply: (index) => applying('pop', (r) => window.api.git.stashApply(r, index), false),
      stashDrop: (index) => run('stash', (r) => window.api.git.stashDrop(r, index)),
      cherryPick: (sha) => applying('cherry-pick', (r) => window.api.git.cherryPick(r, sha), true),
      revert: (sha) => applying('revert', (r) => window.api.git.revert(r, sha), true),
      reset: async (sha, mode) => {
        const r = await run('reset', (root) => window.api.git.reset(root, sha, mode));
        if (r.ok && status?.branch) rewritten.current.add(status.branch);
        return r;
      },
      renameBranch: (from, to) => run('branch', (r) => window.api.git.renameBranch(r, from, to)),
      setUpstream: (branch, upstream) =>
        run('branch', (r) => window.api.git.setUpstream(r, branch, upstream)),
      checkout: (ref) => run('checkout', (r) => window.api.git.checkout(r, ref)),
      createBranch: (name, checkout, from) =>
        run('branch', (r) => window.api.git.createBranch(r, name, checkout, from)),
      deleteBranch: (name, force) =>
        run('branch', (r) => window.api.git.deleteBranch(r, name, force)),
      deleteRemoteBranch: (remote, branch) =>
        run('branch', (r) => window.api.git.deleteRemoteBranch(r, remote, branch)),
      createTag,
      remoteTags,
      tagRemote,
      resolvePushRemote,
      pushTag,
      deleteTag,
      worktreeRemove: (path, force) =>
        run('worktree', (r) => window.api.git.worktreeRemove(r, path, force)),
      commit,
      loadRewordInfo,
      loadCommitMessage,
      commitInHead,
      loadMergeBase,
      reword: async (sha, subject) => {
        let newSha: string | undefined;
        const r = await run('reword', async (root) => {
          const res = await window.api.git.reword(root, sha, subject);
          newSha = res.sha;
          return res;
        });
        // The rewrite gave the commit a new sha: follow it, so the detail pane
        // and the graph's highlight show the new message at once instead of
        // the stale pre-rewrite commit until another row is clicked.
        if (r.ok) {
          setSelectedCommit((prev) =>
            prev?.sha === sha ? { ...prev, sha: newSha ?? prev.sha, subject } : prev,
          );
        }
        return r;
      },
      stagePaths: (paths) => run('stage', (r) => window.api.git.stage(r, paths)),
      unstagePaths: (paths) => run('unstage', (r) => window.api.git.unstage(r, paths)),
      discardAll: () => run('discard', (r) => window.api.git.discardAll(r)),
      discardFiles: (paths) => run('discard', (r) => window.api.git.discardFiles(r, paths)),
      applyHunk: (patch, mode) => run('hunk', (r) => window.api.git.applyPatch(r, patch, mode)),
    }),
    [
      root,
      projectId,
      setWorktree,
      status,
      refs,
      log,
      logTotal,
      extendLog,
      reveal,
      revealCommit,
      ackReveal,
      avatars,
      graphRef,
      setGraphRef,
      selectedCommit,
      openDiff,
      loadingHistory,
      error,
      busy,
      refresh,
      loadDiff,
      loadNumstat,
      loadCommitDiff,
      loadCommitFiles,
      loadRewordInfo,
      loadCommitMessage,
      commitInHead,
      loadMergeBase,
      loadFileBase,
      loadBlobBytes,
      loadConflict,
      merge,
      mergeViewNonce,
      requestMergeView,
      push,
      pushPrompt,
      confirmPushUpstream,
      cancelPushPrompt,
      commit,
      createTag,
      remoteTags,
      tagRemote,
      resolvePushRemote,
      pushTag,
      deleteTag,
      applying,
      run,
    ],
  );

  // Core's half (the explorer, the editor gutter, the repo picker): the same
  // status, from this one reader.
  const statusValue = useMemo<GitStatusValue>(
    () => ({ cwd: root, projectId, status, refresh, loadFileBase }),
    [root, projectId, status, refresh, loadFileBase],
  );

  return (
    <GitStatusContext.Provider value={statusValue}>
      <GitContext.Provider value={value}>{children}</GitContext.Provider>
    </GitStatusContext.Provider>
  );
}
