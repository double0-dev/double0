import type { Sources } from './indexer';
import type { GlanceResult, InsightsQuery, InsightsResult } from './schema';

/** Messages between main (worker-client.ts) and the insights worker. Types only. */
export type ToInsightsWorker =
  | { t: 'index'; id: number; sources: Sources; rebuild?: boolean }
  | { t: 'query'; id: number; query: InsightsQuery; now: number }
  | { t: 'glance'; id: number; query: InsightsQuery; now: number }
  | { t: 'cancel' };

export type FromInsightsWorker =
  | { t: 'progress'; done: number; total: number }
  | { t: 'indexed'; id: number; lastIndexed: number | null }
  | { t: 'result'; id: number; result: InsightsResult }
  | { t: 'glance'; id: number; result: GlanceResult }
  | { t: 'error'; id: number; message: string };

export type InsightsWorkerData = {
  /** `<userData>/usage-insights`: the index and the recorded events. */
  dir: string;
};
