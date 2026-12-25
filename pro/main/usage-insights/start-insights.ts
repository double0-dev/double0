import { app, type BrowserWindow } from 'electron';
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import type { FeatureRegistrar } from '@main/pro-ipc';
import { runtimeFor } from '@main/host-runtime';
import { getDb } from '../../../src/main/db/client';
import { onSessionRowChanged, onSessionRowDeleted } from '../../../src/main/db/ipc';
import { agentSessions, sessionLayouts } from '../../../src/main/db/schema';
import { listMergeRequests } from '../merge-requests';
import { onUsageAccounts } from '../usage/agent-usage';
import { RECORD_DIRS, scanRecords, seenLinks } from './agent-links';
import { createEventLog, createStatusRecorder, pruneEvents, recordLimits } from './events';
import { readEvents } from './indexer';
import { INSIGHTS_CHANNELS, registerInsightsIpc } from './insights-ipc';
import { isTrustedSender } from '@main/ipc-util';
import { baseOf, basesOf, sessionOutcome, type OutcomeDeps, type SessionOutcome } from './outcomes';
import type { GlanceResult, InsightsQuery } from './schema';
import { isDemoInstance } from '@main/app-env';
import { defaultSourceEnv, demoSources, discoverSources } from './sources';
import { createInsightsWorkerClient } from './worker-client';

/**
 * Usage insights in the Overview: the
 * worker client, `insights:*`, what main records from now on, and the
 * triggers that keep the index fresh. Nothing runs at launch: the first
 * pass waits for an Insights open or an idle timer (Performance budget).
 */
export const FIRST_PASS_DELAY_MS = 3 * 60_000;
export const PASS_EVERY_MS = 10 * 60_000;
/** A session that just stopped wrote its last lines: index a little later. */
const AFTER_TURN_MS = 30_000;
/** A session row younger than this is new: its worktree's HEAD is where its work starts. */
const NEW_SESSION_MS = 10 * 60_000;
/** Open requests are a network read: once per repository folder in this long. */
const REQUESTS_TTL_MS = 5 * 60_000;

/** The running insights, for `d0 usage` (it starts in another extension slot). */
let service: { glance: (query: InsightsQuery) => Promise<GlanceResult | null> } | null = null;

/** This run's glance, or null before the first index pass (or with insights off). */
export function insightsGlance(query: InsightsQuery): Promise<GlanceResult | null> {
  return service ? service.glance(query) : Promise.resolve(null);
}

export function startInsights(opts: {
  ipc: FeatureRegistrar;
  userData: string;
  windows: () => Iterable<BrowserWindow>;
}): () => void {
  const dir = join(opts.userData, 'usage-insights');
  const log = createEventLog(dir);
  const links = createEventLog(dir, { prefix: 'links' });
  log.record({ t: Date.now(), e: 'app', state: 'start' });
  void pruneEvents(dir, Date.now());

  // What was linked and started before this run (read once, kept current).
  const known = readEvents(dir).then((events) => ({
    links: seenLinks(events),
    bases: basesOf(events),
  }));

  // Git where the folder lives (CLAUDE.md › runtimeFor), read-only.
  const exec: OutcomeDeps['exec'] = (folder, args) =>
    runtimeFor(folder).exec('git', ['-C', folder, ...args], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
  const requestCache = new Map<string, { at: number; list: ReturnType<OutcomeDeps['requests']> }>();
  const requests: OutcomeDeps['requests'] = (folder) => {
    const hit = requestCache.get(folder);
    if (hit && Date.now() - hit.at < REQUESTS_TTL_MS) return hit.list;
    const list = listMergeRequests(folder).then((answer) =>
      answer.items
        ? answer.items.map((m) => ({
            number: m.number,
            url: m.url,
            draft: m.draft,
            sourceBranch: m.sourceBranch,
          }))
        : null,
    );
    requestCache.set(folder, { at: Date.now(), list });
    return list;
  };

  // The renderer names sessions; main reads their folders from the rows.
  const outcomes = async (ids: string[]): Promise<Record<string, SessionOutcome>> => {
    if (!ids.length) return {};
    const rows = await (
      await getDb()
    )
      .select({ id: agentSessions.id, worktreePath: agentSessions.worktreePath })
      .from(agentSessions)
      .where(inArray(agentSessions.id, ids));
    const { bases } = await known;
    const out: Record<string, SessionOutcome> = {};
    for (const row of rows) {
      if (!row.worktreePath) continue;
      out[row.id] = await sessionOutcome(row.worktreePath, bases.get(row.id), { exec, requests });
    }
    return out;
  };

  const client = createInsightsWorkerClient({
    // Next to main's bundle (its own electron-vite entry); inside app.asar
    // when packaged, which a worker loads from.
    workerFile: join(app.getAppPath(), 'out', 'main', 'usage-insights-worker.js'),
    data: { dir },
    onProgress: (done, total) => indexer.progress(done, total),
  });
  const indexer = registerInsightsIpc({
    ipc: opts.ipc,
    client,
    windows: opts.windows,
    sources: () => ({
      ...(demoSources({
        demo: isDemoInstance({ packaged: !process.defaultApp, demo: process.env.DOUBLE0_DEMO }),
        agentHome: process.env.DOUBLE0_DEMO_AGENT_HOME,
      }) ?? discoverSources(defaultSourceEnv(join(opts.userData, 'agent-usage', 'accounts.json')))),
      chatRoot: join(opts.userData, 'agent-chats'),
    }),
    clearRecorded: () => log.clear(),
    outcomes,
  });
  service = {
    glance: (query) =>
      indexer.status().lastIndexed == null
        ? Promise.resolve(null)
        : client.glance(query, Date.now()),
  };

  // --- links: a tab's conversation → its session ------------------------------
  let scanning = false;
  const scan = async (): Promise<void> => {
    if (scanning) return;
    scanning = true;
    try {
      const db = await getDb();
      await scanRecords(opts.userData, (await known).links, {
        isSession: async (id) =>
          (
            await db
              .select({ id: agentSessions.id })
              .from(agentSessions)
              .where(eq(agentSessions.id, id))
          ).length > 0,
        sessionsOfTab: async (tabId) => {
          const needle = `%${JSON.stringify(tabId)}%`;
          const rows = await db
            .select({ sessionId: sessionLayouts.sessionId })
            .from(sessionLayouts)
            .where(sql`${sessionLayouts.layout}::text like ${needle}`);
          return rows.map((r) => r.sessionId);
        },
        record: (ev) => links.record(ev),
      });
    } catch {
      // Tried again at the next record change or pass.
    } finally {
      scanning = false;
    }
  };
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  const scanSoon = (): void => {
    scanTimer ??= setTimeout(() => {
      scanTimer = null;
      void scan();
    }, 2_000);
  };
  const watchers: FSWatcher[] = [];
  for (const { dir: recordDir } of RECORD_DIRS) {
    try {
      watchers.push(watch(join(opts.userData, recordDir), scanSoon));
    } catch {
      // No such folder yet: the pass timer scans it once it exists.
    }
  }

  // --- a new session's start, for its outcomes -------------------------------
  const pendingBase = new Set<string>();
  const noteBase = async (row: {
    id: string;
    worktreePath: string;
    createdAt: unknown;
  }): Promise<void> => {
    const created = new Date(row.createdAt as string).getTime();
    if (!Number.isFinite(created) || Date.now() - created > NEW_SESSION_MS) return;
    const { bases } = await known;
    if (bases.has(row.id) || pendingBase.has(row.id)) return;
    pendingBase.add(row.id);
    try {
      const base = await baseOf(row.worktreePath, exec);
      // The worktree may not be checked out yet: the next row change tries again.
      if (!base) return;
      bases.set(row.id, base);
      links.record({
        t: Date.now(),
        e: 'base',
        session: row.id,
        sha: base.sha,
        branch: base.branch,
      });
    } finally {
      pendingBase.delete(row.id);
    }
  };

  const status = createStatusRecorder(log);
  let afterTurn: ReturnType<typeof setTimeout> | null = null;
  const offRows = onSessionRowChanged((row) => {
    status.row(row);
    const r = row as {
      id?: unknown;
      status?: unknown;
      worktreePath?: unknown;
      createdAt?: unknown;
    };
    if (typeof r.id === 'string' && typeof r.worktreePath === 'string' && r.worktreePath)
      void noteBase({ id: r.id, worktreePath: r.worktreePath, createdAt: r.createdAt });
    if ((r.status === 'idle' || r.status === 'finished') && !afterTurn)
      afterTurn = setTimeout(() => {
        afterTurn = null;
        void indexer.refresh();
      }, AFTER_TURN_MS);
  });
  const offDeleted = onSessionRowDeleted((id) => status.deleted(id));
  const offLimits = onUsageAccounts(recordLimits(log));

  const pass = (): void => {
    void scan();
    void indexer.refresh();
  };
  const first = setTimeout(pass, FIRST_PASS_DELAY_MS);
  const every = setInterval(pass, PASS_EVERY_MS);

  return () => {
    service = null;
    clearTimeout(first);
    clearInterval(every);
    if (afterTurn) clearTimeout(afterTurn);
    if (scanTimer) clearTimeout(scanTimer);
    for (const w of watchers) w.close();
    offRows();
    offDeleted();
    offLimits();
    indexer.dispose();
    log.record({ t: Date.now(), e: 'app', state: 'quit' });
    void log.dispose();
    void links.dispose();
    void client.dispose();
  };
}

/** What `insights:*` answer while the user has usage insights turned off. */
export const INSIGHTS_OFF = { error: 'Usage insights are turned off in Settings' } as const;

/**
 * Settings › General › Usage insights: `startInsights` while the switch is
 * on, nothing indexed or recorded while it is off - started and stopped as
 * it flips. Off, `insights:*` stay registered and answer `INSIGHTS_OFF`
 * (the status calls null), so a window that still asks gets an answer.
 */
export function startInsightsWhileOn(opts: {
  ipc: FeatureRegistrar;
  userData: string;
  windows: () => Iterable<BrowserWindow>;
  enabled: () => boolean;
  onChange: (listener: () => void) => () => void;
  /** For tests. */
  start?: typeof startInsights;
}): () => void {
  const start = opts.start ?? startInsights;
  let stop: (() => void) | null = null;
  let stubbed = false;
  const stub = (): void => {
    for (const channel of INSIGHTS_CHANNELS) {
      const status =
        channel === 'insights:status' ||
        channel === 'insights:refresh' ||
        channel === 'insights:rebuild';
      opts.ipc.handle(channel, (event) => {
        if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
        return status ? null : INSIGHTS_OFF;
      });
    }
    stubbed = true;
  };
  const unstub = (): void => {
    if (!stubbed) return;
    for (const channel of INSIGHTS_CHANNELS) opts.ipc.removeHandler(channel);
    stubbed = false;
  };
  const apply = (): void => {
    const on = opts.enabled();
    if (on && !stop) {
      unstub();
      stop = start({ ipc: opts.ipc, userData: opts.userData, windows: opts.windows });
    } else if (!on && stop) {
      stop();
      stop = null;
      stub();
    } else if (!on && !stubbed) stub();
  };
  apply();
  const off = opts.onChange(apply);
  return () => {
    off();
    stop?.();
    stop = null;
    unstub();
  };
}
