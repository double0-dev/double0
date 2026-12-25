import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { SessionOutcome } from '../main/usage-insights/outcomes';
import type {
  GlanceResult,
  IndexStatus,
  InsightsQuery,
  InsightsResult,
} from '../main/usage-insights/schema';

/**
 * Usage insights in the Overview (pro/main/usage-insights/): a query answered in main's worker, the
 * index status and its pushes, refresh / rebuild, and clearing what was
 * recorded.
 */
export const insightsBridge = {
  query: (
    query: InsightsQuery,
  ): Promise<{ result: InsightsResult } | { error: string; code?: string }> =>
    ipcRenderer.invoke('insights:query', query),
  /** Per session, today, this week: null before the run's first index pass. */
  glance: (
    query: InsightsQuery,
  ): Promise<{ glance: GlanceResult | null } | { error: string; code?: string }> =>
    ipcRenderer.invoke('insights:glance', query),
  outcomes: (
    sessions: string[],
  ): Promise<{ outcomes: Record<string, SessionOutcome> } | { error: string; code?: string }> =>
    ipcRenderer.invoke('insights:outcomes', { sessions }),
  status: (): Promise<IndexStatus | null> => ipcRenderer.invoke('insights:status'),
  refresh: (): Promise<IndexStatus | null> => ipcRenderer.invoke('insights:refresh'),
  rebuild: (): Promise<IndexStatus | null> => ipcRenderer.invoke('insights:rebuild'),
  clearRecorded: (): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('insights:clearRecorded'),
  onChanged: (cb: (status: IndexStatus) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, status: IndexStatus): void => cb(status);
    ipcRenderer.on('insights:changed', handler);
    return () => ipcRenderer.removeListener('insights:changed', handler);
  },
};
