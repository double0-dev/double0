import { appendFile, chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageAccount } from '../usage/agent-usage-model';
import type { InsightsEvent } from './schema';

/**
 * What double0 records from now on for Insights' time and limits:
 * appended to `events-<YYYY-MM>.ndjson` in batches (1 s, never
 * a synchronous write in main), private to the user, pruned after 400 days.
 * Not rebuildable - "Clear recorded history" is the only way it goes.
 */
export const EVENTS_FLUSH_MS = 1_000;
const KEEP_DAYS = 400;

const monthOf = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export type EventLog = {
  record: (ev: InsightsEvent) => void;
  flush: () => Promise<void>;
  clear: () => Promise<void>;
  dispose: () => Promise<void>;
};

/**
 * `prefix`: `events` (time and limits - what "Clear history" removes) or
 * `links` (which agent conversation and which start belong to a session -
 * attribution, kept).
 */
export function createEventLog(
  dir: string,
  opts: { flushMs?: number; prefix?: 'events' | 'links' } = {},
): EventLog {
  const prefix = opts.prefix ?? 'events';
  let queue: InsightsEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let writing: Promise<void> = Promise.resolve();

  const write = async (batch: InsightsEvent[]): Promise<void> => {
    if (!batch.length) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const byMonth = new Map<string, string>();
    for (const ev of batch)
      byMonth.set(monthOf(ev.t), (byMonth.get(monthOf(ev.t)) ?? '') + JSON.stringify(ev) + '\n');
    for (const [month, text] of byMonth) {
      const file = join(dir, `${prefix}-${month}.ndjson`);
      await appendFile(file, text, { mode: 0o600 });
      await chmod(file, 0o600).catch(() => undefined);
    }
  };

  const flush = (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = queue;
    queue = [];
    writing = writing.then(() => write(batch)).catch(() => undefined);
    return writing;
  };

  return {
    record(ev) {
      queue.push(ev);
      timer ??= setTimeout(() => void flush(), opts.flushMs ?? EVENTS_FLUSH_MS);
    },
    flush,
    async clear() {
      queue = [];
      await writing;
      for (const name of await readdir(dir).catch(() => [] as string[]))
        if (name.startsWith(`${prefix}-`) && /-\d{4}-\d{2}\.ndjson$/.test(name))
          await rm(join(dir, name), { force: true });
    },
    dispose: flush,
  };
}

/** Remove event files whose whole month ended more than 400 days ago. */
export async function pruneEvents(dir: string, now: number): Promise<void> {
  const cutoff = monthOf(now - KEEP_DAYS * 86_400_000);
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^events-(\d{4}-\d{2})\.ndjson$/.exec(name);
    // Links are attribution, not history: never pruned.
    if (m && m[1] < cutoff) await rm(join(dir, name), { force: true });
  }
}

/**
 * The session status recorder: fed every session row main sees.
 * Keeps its own last status per session - the row hook carries the new row
 * only and fires on label and `updatedAt` writes too - so only a CHANGE is
 * recorded; the first sight of a session is recorded as its state from now.
 */
export function createStatusRecorder(log: EventLog, now: () => number = Date.now) {
  const last = new Map<string, string>();
  return {
    row(row: unknown): void {
      const r = row as { id?: unknown; status?: unknown };
      if (typeof r?.id !== 'string' || typeof r.status !== 'string') return;
      if (last.get(r.id) === r.status) return;
      last.set(r.id, r.status);
      log.record({ t: now(), e: 'status', session: r.id, status: r.status });
    },
    deleted(id: string): void {
      last.delete(id);
      log.record({ t: now(), e: 'deleted', session: id });
    },
  };
}

/**
 * A plan window's point is kept when it moved by a point or more, or reset.
 * Accounts on this computer only - remote hosts are a non-goal.
 */
export function recordLimits(log: Pick<EventLog, 'record'>, now: () => number = Date.now) {
  const last = new Map<string, { percent: number; resetsAt: number | null }>();
  return (accounts: UsageAccount[]): void => {
    for (const a of accounts) {
      if (a.hostId) continue;
      for (const w of a.windows) {
        const key = `${a.key}\u001f${w.id}`;
        const prev = last.get(key);
        const moved =
          !prev || Math.abs(prev.percent - w.usedPercent) >= 1 || prev.resetsAt !== w.resetsAt;
        if (!moved) continue;
        last.set(key, { percent: w.usedPercent, resetsAt: w.resetsAt });
        log.record({
          t: now(),
          e: 'limit',
          account: a.key,
          label: a.email ?? a.label,
          window: w.id,
          windowLabel: w.label,
          percent: w.usedPercent,
          resetsAt: w.resetsAt,
        });
      }
    }
  };
}
