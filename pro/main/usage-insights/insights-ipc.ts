import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import { isTrustedSender } from '@main/ipc-util';
import type { FeatureRegistrar } from '@main/pro-ipc';
import type { Sources } from './indexer';
import type { IndexStatus, InsightsQuery } from './schema';
import type { SessionOutcome } from './outcomes';
import type { InsightsWorkerClient } from './worker-client';

/**
 * `insights:*`, behind the `usage` feature: a query
 * answered in the worker, the index status, refresh / rebuild, and clearing
 * what was recorded. Progress is pushed as `insights:changed`, throttled.
 */
export const INSIGHTS_CHANNELS = [
  'insights:query',
  'insights:status',
  'insights:refresh',
  'insights:rebuild',
  'insights:clearRecorded',
  'insights:glance',
  'insights:outcomes',
] as const;

const MAX_ROOTS = 5_000;
const querySchema = z.strictObject({
  roots: z
    .array(z.strictObject({ key: z.string().max(200), path: z.string().min(1).max(4096) }))
    .max(MAX_ROOTS),
  include: z.array(z.string().max(200)).max(MAX_ROOTS).nullable(),
  period: z.enum(['today', '7d', '30d', 'all']),
  sessionKeys: z.record(z.string().max(200), z.string().max(200)),
});

const outcomesSchema = z.strictObject({
  sessions: z.array(z.string().uuid()).max(50),
});

export type InsightsIpcDeps = {
  ipc: FeatureRegistrar;
  client: InsightsWorkerClient;
  sources: () => Sources;
  windows: () => Iterable<BrowserWindow>;
  clearRecorded: () => Promise<void>;
  /** Commits, lines and the open request of each session (by id; main reads its folder). */
  outcomes: (sessionIds: string[]) => Promise<Record<string, SessionOutcome>>;
  now?: () => number;
};

export type InsightsIndexer = {
  /** Start a pass unless one runs; resolves when it ends. */
  refresh(opts?: { rebuild?: boolean }): Promise<void>;
  status(): IndexStatus;
  /** Progress from the worker. */
  progress(done: number, total: number): void;
  dispose(): void;
};

export function registerInsightsIpc(deps: InsightsIpcDeps): InsightsIndexer {
  const now = deps.now ?? Date.now;
  let status: IndexStatus = {
    state: 'idle',
    done: 0,
    total: 0,
    lastIndexed: null,
    folders: [],
    error: null,
  };
  let running: Promise<void> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;

  const push = (): void => {
    pushTimer = null;
    for (const w of deps.windows())
      if (!w.isDestroyed()) w.webContents.send('insights:changed', status);
  };
  const schedulePush = (immediate = false): void => {
    if (immediate) {
      if (pushTimer) clearTimeout(pushTimer);
      push();
    } else pushTimer ??= setTimeout(push, 500);
  };

  const refresh = (opts: { rebuild?: boolean } = {}): Promise<void> => {
    if (running && !opts.rebuild) return running;
    const sources = deps.sources();
    const folders = [
      ...sources.claudeDirs,
      ...sources.codexDirs,
      ...(sources.opencodeDb ? [sources.opencodeDb] : []),
    ];
    status = { ...status, state: 'indexing', done: 0, total: 0, folders, error: null };
    schedulePush(true);
    const pass = (running ?? Promise.resolve())
      .then(() => deps.client.index(sources, opts))
      .then((lastIndexed) => {
        status = { ...status, state: 'idle', lastIndexed: lastIndexed ?? now() };
      })
      .catch((err: unknown) => {
        status = {
          ...status,
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
      })
      .finally(() => {
        if (running === pass) running = null;
        schedulePush(true);
      });
    running = pass;
    return pass;
  };

  deps.ipc.handle('insights:query', async (event, raw: unknown) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) return { error: 'Invalid query' };
    // The first query of a run waits for a pass, so it never answers empty.
    if (status.lastIndexed == null) await refresh();
    try {
      return { result: await deps.client.query(parsed.data as InsightsQuery, now()) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  // The sidebar, status bar, budgets and the weekly summary: small, frequent,
  // and never the first pass of a run - before one, it answers null.
  deps.ipc.handle('insights:glance', async (event, raw: unknown) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) return { error: 'Invalid query' };
    if (status.lastIndexed == null) return { glance: null };
    try {
      return { glance: await deps.client.glance(parsed.data as InsightsQuery, now()) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  deps.ipc.handle('insights:outcomes', async (event, raw: unknown) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    const parsed = outcomesSchema.safeParse(raw);
    if (!parsed.success) return { error: 'Invalid request' };
    try {
      return { outcomes: await deps.outcomes(parsed.data.sessions) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  deps.ipc.handle('insights:status', (event) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    return status;
  });
  deps.ipc.handle('insights:refresh', (event) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    void refresh();
    return status;
  });
  deps.ipc.handle('insights:rebuild', (event) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    deps.client.cancel();
    void refresh({ rebuild: true });
    return status;
  });
  deps.ipc.handle('insights:clearRecorded', async (event) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    await deps.clearRecorded();
    return { ok: true as const };
  });

  return {
    refresh,
    status: () => status,
    progress(done, total) {
      status = { ...status, done, total };
      schedulePush();
    },
    dispose() {
      if (pushTimer) clearTimeout(pushTimer);
      for (const channel of INSIGHTS_CHANNELS) deps.ipc.removeHandler(channel);
    },
  };
}
