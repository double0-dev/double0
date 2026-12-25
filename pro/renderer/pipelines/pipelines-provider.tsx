import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  PipelinesContext,
  type PipelineBusy,
  type PipelinesContextValue,
  type PipelinesSnapshot,
} from './pipelines-context';

/**
 * Holds one workspace view's pipelines state and the action surface over the
 * IPC bridge - the only caller of `window.api.pipelines.*` (mirrors
 * git-provider.tsx). Subscribes to main's feed while this view is the active
 * one - overlay open or not, so the rail badge can report a running/failed
 * pipeline in the background (an unavailable project's feed does no work, so
 * projects on other hosts cost nothing). Main polls (fast) and rides the GitLab
 * websocket (slow safety poll) - GitHub only polls - pushing snapshots down
 * `pipelines:changed`.
 * Hidden sessions never subscribe.
 */
export function PipelinesProvider({
  cwd,
  active,
  children,
}: {
  /** Project root; null = no project, undefined = project still resolving. */
  cwd: string | null | undefined;
  /** Only the visible session's provider talks to main. */
  active: boolean;
  children: ReactNode;
}) {
  const [snapshot, setSnapshot] = useState<PipelinesSnapshot | null>(null);
  const [refFilter, setRefFilter] = useState<string | null>(null);
  const [workflowFilter, setWorkflowFilter] = useState<string | null>(null);
  const [busy, setBusy] = useState<PipelineBusy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const root = typeof cwd === 'string' && cwd ? cwd : null;
  const canLoad = active && root != null && !!window.api?.pipelines;

  // Drop stale state immediately when the project we're looking at changes.
  useEffect(() => {
    setSnapshot(null);
    setRefFilter(null);
    setWorkflowFilter(null);
    setBusy(null);
    setActionError(null);
  }, [root]);

  // The feed lifecycle: subscribe while this view is the active one,
  // unsubscribe when it goes hidden (ref-counted in main; StrictMode's double
  // effects pair up).
  useEffect(() => {
    if (!canLoad || !root) return;
    const api = window.api.pipelines;
    let live = true;
    const subscribed = api.subscribe(root);
    // Cache-first paint for a reopen; the subscribe's push follows with fresh data.
    void api.list(root).then((r) => {
      if (live && r.snapshot) setSnapshot(r.snapshot);
    });
    const off = api.onChanged((r, snap) => {
      if (r === root) setSnapshot(snap);
    });
    return () => {
      live = false;
      off();
      // After the subscribe settled: main counts per window, in order.
      void subscribed.catch(() => null).then(() => void api.unsubscribe(root));
    };
  }, [canLoad, root]);

  const refresh = useCallback(() => {
    if (root && window.api?.pipelines) void window.api.pipelines.refresh(root);
  }, [root]);

  // One row action at a time; main refetches the feed on success, so the
  // outcome arrives as a pushed snapshot rather than a local mutation. The
  // in-flight gate is a ref so StrictMode double-invocations can't double-fire.
  const busyRef = useRef<PipelineBusy>(null);
  const runAction = useCallback(
    (
      kind: NonNullable<PipelineBusy>['kind'],
      id: string,
      call: () => Promise<{ error?: string }>,
    ) => {
      if (!root || busyRef.current) return;
      busyRef.current = { kind, id };
      setBusy(busyRef.current);
      setActionError(null);
      void call()
        .then((r) => {
          if (r.error) setActionError(r.error);
        })
        .catch((err) => setActionError(err instanceof Error ? err.message : 'Action failed.'))
        .finally(() => {
          busyRef.current = null;
          setBusy(null);
        });
    },
    [root],
  );

  const retryPipeline = useCallback(
    (id: string) => runAction('retry', id, () => window.api.pipelines.retry(root!, id)),
    [runAction, root],
  );
  const retryFailedJobs = useCallback(
    (id: string) =>
      runAction('retry-failed', id, () => window.api.pipelines.retryFailed(root!, id)),
    [runAction, root],
  );
  const cancelPipeline = useCallback(
    (id: string) => runAction('cancel', id, () => window.api.pipelines.cancel(root!, id)),
    [runAction, root],
  );
  const playJob = useCallback(
    (pipelineId: string, jobId: string) =>
      runAction('play', pipelineId, () => window.api.pipelines.playJob(root!, jobId)),
    [runAction, root],
  );
  // Job-level actions from the stage popover; busy is keyed by the JOB id so
  // only that popover row's button spins.
  const retryJob = useCallback(
    (jobId: string) =>
      runAction('retry-job', jobId, () => window.api.pipelines.retryJob(root!, jobId)),
    [runAction, root],
  );
  const cancelJob = useCallback(
    (jobId: string) =>
      runAction('cancel-job', jobId, () => window.api.pipelines.cancelJob(root!, jobId)),
    [runAction, root],
  );

  // Load more appends the next page locally - the feed cache keeps holding
  // page one; the extended list lives only in this view (like the git log
  // window, it re-collapses on the next full snapshot… which is fine: a
  // refetch means something changed above the fold anyway).
  const loadMore = useCallback(() => {
    if (!root || !window.api?.pipelines || loadingMore) return;
    const cursor = snapshot?.cursor;
    if (!cursor || !snapshot?.hasNextPage) return;
    setLoadingMore(true);
    void window.api.pipelines
      .list(root, { cursor })
      .then((r) => {
        if (!r.snapshot || r.snapshot.error) return;
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                pipelines: [...prev.pipelines, ...(r.snapshot?.pipelines ?? [])],
                hasNextPage: r.snapshot?.hasNextPage ?? false,
                cursor: r.snapshot?.cursor ?? null,
              }
            : prev,
        );
      })
      .finally(() => setLoadingMore(false));
  }, [root, snapshot, loadingMore]);

  const clearActionError = useCallback(() => setActionError(null), []);

  const value = useMemo<PipelinesContextValue>(
    () => ({
      root,
      snapshot,
      loading: snapshot == null,
      refFilter,
      setRefFilter,
      workflowFilter,
      setWorkflowFilter,
      busy,
      actionError,
      clearActionError,
      refresh,
      loadMore,
      loadingMore,
      retryPipeline,
      retryFailedJobs,
      cancelPipeline,
      playJob,
      retryJob,
      cancelJob,
    }),
    [
      root,
      snapshot,
      refFilter,
      workflowFilter,
      busy,
      actionError,
      clearActionError,
      refresh,
      loadMore,
      loadingMore,
      retryPipeline,
      retryFailedJobs,
      cancelPipeline,
      playJob,
      retryJob,
      cancelJob,
    ],
  );

  return <PipelinesContext.Provider value={value}>{children}</PipelinesContext.Provider>;
}
