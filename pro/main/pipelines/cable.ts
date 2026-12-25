/**
 * Realtime accelerator: GitLab GraphQL subscriptions over the Action Cable
 * WebSocket at wss://gitlab.com/-/cable (the channel GitLab's own UI uses;
 * external handshake + PAT auth verified 2026-08-04).
 *
 * Events are INVALIDATION TRIGGERS only - the payload is never read as state;
 * every event just asks the feed to refetch. That makes the Experiment-flagged
 * subscription shape a non-risk, and lets a fallback ladder degrade silently:
 *   ciPipelineStatusesUpdated(projectFullPath)   (18.6, project-wide)
 *   → ciJobProcessed(projectId)                  (stable, any job state change)
 *   → give up (the caller's poller stays on its fast cadence).
 *
 * Auth rides `?private_token=` (Node's undici WebSocket can't set handshake
 * headers); protocol is Action Cable's JSON framing on the
 * `actioncable-v1-json` subprotocol. Server pings arrive ~every 3s - a
 * watchdog reconnects (capped backoff) when they stop.
 */

const CABLE_URL = 'wss://gitlab.com/-/cable';

/** No frame for this long = the connection is dead (pings come every ~3s). */
const WATCHDOG_MS = 15_000;
/** How long a subscribe attempt may wait for its confirm before falling back. */
const CONFIRM_TIMEOUT_MS = 8_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const SUB_PIPELINES = `subscription($fullPath: ID!) {
  ciPipelineStatusesUpdated(projectFullPath: $fullPath) { id }
}`;
const SUB_JOBS = `subscription($projectId: ProjectID!) {
  ciJobProcessed(projectId: $projectId) { id }
}`;

export type CableHandle = { dispose: () => void };

export function connectPipelinesCable(opts: {
  token: string;
  /** `group/project` full path (first ladder rung). */
  projectRef: string;
  /** Project GID (`gid://gitlab/Project/123`) for the fallback rung; null skips it. */
  projectId: string | null;
  /** A CI event arrived - refetch (debounced by the caller). */
  onEvent: () => void;
  /** Subscription confirmed / lost - drives the poll cadence + live dot. */
  onLive: (live: boolean) => void;
}): CableHandle {
  let ws: WebSocket | null = null;
  let disposed = false;
  let backoff = BACKOFF_START_MS;
  let watchdog: NodeJS.Timeout | null = null;
  let confirmTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;

  const rungs: { query: string; variables: Record<string, unknown> }[] = [
    { query: SUB_PIPELINES, variables: { fullPath: opts.projectRef } },
    ...(opts.projectId ? [{ query: SUB_JOBS, variables: { projectId: opts.projectId } }] : []),
  ];
  let rung = 0;
  let confirmed = false;

  const clearTimers = (): void => {
    if (watchdog) clearTimeout(watchdog);
    if (confirmTimer) clearTimeout(confirmTimer);
    watchdog = null;
    confirmTimer = null;
  };

  const armWatchdog = (): void => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      // Pings stopped - the socket is dead even if close never fired.
      ws?.close();
    }, WATCHDOG_MS);
  };

  const scheduleReconnect = (): void => {
    if (disposed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  };

  const identifier = (): string =>
    JSON.stringify({ channel: 'GraphqlChannel', ...rungs[rung], operationName: null });

  const subscribe = (): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN || rung >= rungs.length) return;
    confirmed = false;
    ws.send(JSON.stringify({ command: 'subscribe', identifier: identifier() }));
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      // This rung never confirmed (field gated/removed) - try the next one.
      if (confirmed || disposed) return;
      rung += 1;
      if (rung < rungs.length) subscribe();
      // Out of rungs: stay connected but not live; the poller carries the load.
    }, CONFIRM_TIMEOUT_MS);
  };

  const connect = (): void => {
    if (disposed) return;
    clearTimers();
    rung = 0;
    try {
      ws = new WebSocket(`${CABLE_URL}?private_token=${encodeURIComponent(opts.token)}`, [
        'actioncable-v1-json',
      ]);
    } catch {
      scheduleReconnect();
      return;
    }
    ws.addEventListener('message', (event: MessageEvent) => {
      armWatchdog();
      let frame: { type?: unknown; identifier?: unknown; message?: unknown };
      try {
        frame = JSON.parse(String(event.data)) as typeof frame;
      } catch {
        return;
      }
      if (frame.type === 'welcome') {
        backoff = BACKOFF_START_MS;
        subscribe();
      } else if (frame.type === 'confirm_subscription') {
        confirmed = true;
        if (confirmTimer) clearTimeout(confirmTimer);
        opts.onLive(true);
      } else if (frame.type === 'reject_subscription') {
        rung += 1;
        if (rung < rungs.length) subscribe();
      } else if (frame.message !== undefined && frame.type === undefined) {
        // A GraphQL result frame - something changed; the payload itself is ignored.
        opts.onEvent();
      }
    });
    const onGone = (): void => {
      clearTimers();
      if (confirmed) opts.onLive(false);
      confirmed = false;
      scheduleReconnect();
    };
    ws.addEventListener('close', onGone);
    ws.addEventListener('error', () => {
      // 'close' follows and does the work; the handler just silences the event.
    });
    armWatchdog();
  };

  connect();

  return {
    dispose: () => {
      disposed = true;
      clearTimers();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const socket = ws;
      ws = null;
      try {
        socket?.close();
      } catch {
        // Already closed.
      }
    },
  };
}
