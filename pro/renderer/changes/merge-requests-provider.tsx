import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useGit } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import type { MergeRequest, MergeRequestsContext } from './merge-requests-view';
import { claimOffer, forgetOffer } from './request-offer';

/** Poll cadence while the Changes tool is open. */
const POLL_MS = 60_000;

/**
 * Open merge / pull requests of the repo the Changes tool shows, for the dock
 * section and the MR panel.
 * Asks main when the tool opens, every minute while it stays open, when the
 * window regains focus and after a fetch / pull / push; never while hidden.
 * Mounted inside GitProvider - it follows its root (the session's repo, a
 * picked worktree, or a folder-of-repos pick).
 */
export function MergeRequestsProvider({
  active,
  changesOpen,
  children,
}: {
  active: boolean;
  changesOpen: boolean;
  children: ReactNode;
}) {
  const git = useGit();
  const root = git.cwd;
  const live = active && changesOpen && root != null && !!window.api?.mergeRequests;

  const [context, setContext] = useState<MergeRequestsContext | null>(null);
  const [items, setItems] = useState<MergeRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<MergeRequest | null>(null);
  const [tick, setTick] = useState(0);
  const fresh = useRef(false);
  /** A request just created here: opened in the panel once the list has it. */
  const pendingReveal = useRef<number | null>(null);

  // Another repo, another list.
  useEffect(() => {
    setContext(null);
    setItems(null);
    setError(null);
    setSelected(null);
  }, [root]);

  const refresh = useCallback(() => {
    fresh.current = true;
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!live || !root) return;
    let alive = true;
    setLoading(true);
    const wantFresh = fresh.current;
    fresh.current = false;
    void window.api.mergeRequests.list(root, { fresh: wantFresh }).then((r) => {
      if (!alive) return;
      setLoading(false);
      if (r.context) setContext(r.context);
      if (r.items) {
        setItems(r.items);
        // Keep the panel on the same MR with its fresh data - or close it
        // when the MR is no longer open (merged, closed).
        const created =
          pendingReveal.current !== null
            ? r.items.find((m) => m.number === pendingReveal.current)
            : undefined;
        if (created) pendingReveal.current = null;
        setSelected((prev) =>
          created
            ? created
            : prev
              ? (r.items?.find((m) => m.number === prev.number) ?? null)
              : prev,
        );
      } else if (r.context && !r.context.available) setItems(null);
      setError(r.error ?? null);
    });
    return () => {
      alive = false;
    };
  }, [live, root, tick]);

  // Poll + focus refresh while the tool is open.
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setTick((t) => t + 1), POLL_MS);
    const onFocus = (): void => setTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [live]);

  // A fetch / pull / push can change what is open (a pushed branch's MR, a
  // merged one) - ask again, skipping main's cache, once it finishes.
  const prevBusy = useRef(git.busy);
  const [offer, setOffer] = useState<string | null>(null);
  const pushedBranch = git.status?.repo && !git.status.detached ? git.status.branch : null;
  useEffect(() => {
    const was = prevBusy.current;
    prevBusy.current = git.busy;
    if (git.busy === null && (was === 'fetch' || was === 'pull' || was === 'push')) refresh();
    // After a clean push, offer a request for a branch that has none - once
    // per branch. Asked of the provider
    // here even with the tool closed: the drawer pushes too.
    if (git.busy !== null || was !== 'push' || git.error !== null) return;
    const branch = pushedBranch;
    if (!root || !branch || !window.api?.mergeRequests || !claimOffer(root, branch)) return;
    void window.api.mergeRequests.list(root, { fresh: true }).then((r) => {
      if (!r.context?.available || !r.items) return forgetOffer(root, branch);
      // The words (pull vs merge request) and the dialog need it, tool closed or not.
      setContext(r.context);
      if (r.context.defaultBranch === branch) return;
      if (r.items.some((m) => m.sourceBranch === branch)) return;
      setOffer(branch);
    });
  }, [git.busy, git.error, refresh, root, pushedBranch]);
  // Another repo: its offer is not this one's.
  useEffect(() => setOffer(null), [root]);

  // Selecting an MR reveals its source branch tip: the local branch when it
  // exists, else the remote-tracking one - fetched first when this clone has
  // never seen it.
  const { refs, revealCommit, fetchRemote } = git;
  const select = useCallback(
    (mr: MergeRequest | null) => {
      setSelected(mr);
      // A fork's branch is not on this clone's origin - nothing to reveal.
      if (!mr || mr.fromFork) return;
      const branch = mr.sourceBranch;
      if (refs?.branches.some((b) => b.name === branch)) {
        void revealCommit(branch);
        return;
      }
      const tracking = refs?.remotes.find((r) => r.branches.includes(branch));
      if (tracking) {
        void revealCommit(`${tracking.name}/${branch}`);
        return;
      }
      void fetchRemote().then((r) => {
        if (r.ok) void revealCommit(`origin/${branch}`);
      });
    },
    [refs, revealCommit, fetchRemote],
  );

  const reveal = useCallback(
    (number: number) => {
      pendingReveal.current = number;
      refresh();
    },
    [refresh],
  );

  const dismissOffer = useCallback(() => setOffer(null), []);
  const [merged, setMerged] = useState<{ source: string; target: string } | null>(null);
  const noteMerged = useCallback(
    (source: string, target: string) => setMerged({ source, target }),
    [],
  );
  const dismissMerged = useCallback(() => setMerged(null), []);
  // Another repo, another branch: the offer was this one's.
  useEffect(() => setMerged(null), [root]);

  const value = useMemo<MergeRequestsValue>(
    () => ({
      context,
      items,
      error,
      loading,
      selected,
      select,
      refresh,
      reveal,
      offer,
      dismissOffer,
      merged,
      noteMerged,
      dismissMerged,
    }),
    [
      context,
      items,
      error,
      loading,
      selected,
      select,
      refresh,
      reveal,
      offer,
      dismissOffer,
      merged,
      noteMerged,
      dismissMerged,
    ],
  );

  return (
    <MergeRequestsContextValue.Provider value={value}>
      {children}
    </MergeRequestsContextValue.Provider>
  );
}
