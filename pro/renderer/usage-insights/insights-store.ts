import { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  IndexStatus,
  InsightsPeriod,
  InsightsQuery,
  InsightsResult,
} from '../../main/usage-insights/schema';
import { withActiveWorkspace } from '@renderer/lib/search/search-workspace-bridge';
import { getBuiltinTools, useInsightsEnabled } from '../builtin-tools/settings';

/**
 * Usage insights' renderer state: the
 * Overview's Sessions / Insights choice and the period (window memory, like
 * the Overview filter - every session view mounts its own Overview), the
 * index status main pushes, and a query hook that asks again when an index
 * pass lands.
 */
export type OverviewMode = 'sessions' | 'insights';
type ModeState = { mode: OverviewMode; period: InsightsPeriod };

let modeState: ModeState = { mode: 'sessions', period: '7d' };
const modeListeners = new Set<() => void>();

export function setInsightsMode(patch: Partial<ModeState>): void {
  modeState = { ...modeState, ...patch };
  for (const l of modeListeners) l();
}

export const getInsightsMode = (): ModeState => modeState;

export function useInsightsMode(): ModeState {
  const state = useSyncExternalStore(
    (l) => {
      modeListeners.add(l);
      return () => modeListeners.delete(l);
    },
    () => modeState,
  );
  // Usage insights turned off: the Overview is its sessions only.
  const on = useInsightsEnabled();
  return on || state.mode !== 'insights' ? state : { ...state, mode: 'sessions' };
}

const isStatus = (v: unknown): v is IndexStatus =>
  !!v && typeof v === 'object' && typeof (v as IndexStatus).state === 'string';

let status: IndexStatus | null = null;
const statusListeners = new Set<() => void>();
let connected = false;
const setStatus = (next: IndexStatus): void => {
  status = next;
  for (const l of statusListeners) l();
};

function connect(): void {
  if (connected) return;
  const bridge = window.api?.insights;
  if (!bridge) return;
  connected = true;
  bridge.onChanged((s) => {
    if (isStatus(s)) setStatus(s);
  });
  void bridge.status().then((s) => {
    if (isStatus(s)) setStatus(s);
  });
}

export function useIndexStatus(): IndexStatus | null {
  return useSyncExternalStore(
    (l) => {
      connect();
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
    () => status,
  );
}

export type InsightsAnswer =
  | { state: 'loading' }
  /**
   * `query` is the one this result answers - not the one asked now. A view
   * derives what it lists from it, or for a moment it mixes the new filter
   * with the old numbers (a row appeared and went - the jump, 2026-12-02).
   */
  | { state: 'ready'; result: InsightsResult; query: InsightsQuery }
  | { state: 'error'; message: string };

/**
 * Ask main for `query` while `active`, and again whenever an index pass ends
 * (the status goes back to idle).
 */
export function useInsights(query: InsightsQuery, active: boolean): InsightsAnswer {
  const [answer, setAnswer] = useState<InsightsAnswer>({ state: 'loading' });
  const idx = useIndexStatus();
  const passes = idx?.lastIndexed ?? 0;
  const key = JSON.stringify(query);
  useEffect(() => {
    if (!active) return;
    const bridge = window.api?.insights;
    if (!bridge) {
      setAnswer({ state: 'error', message: 'Insights are not available here.' });
      return;
    }
    let alive = true;
    const asked = JSON.parse(key) as InsightsQuery;
    void bridge.query(asked).then((reply) => {
      if (!alive) return;
      if (reply && 'result' in reply)
        setAnswer({ state: 'ready', result: reply.result, query: asked });
      else
        setAnswer({
          state: 'error',
          message: reply?.error ?? 'Insights could not be read.',
        });
    });
    return () => {
      alive = false;
    };
  }, [key, active, passes]);
  return answer;
}

export const refreshInsights = (): void => void window.api?.insights?.refresh();
export const rebuildInsights = (): void => void window.api?.insights?.rebuild();
export async function clearRecordedInsights(): Promise<boolean> {
  const reply = await window.api?.insights?.clearRecorded();
  return !!reply && 'ok' in reply;
}

/** How many Overview views show right now (a window mounts its view only while the tool is open). */
let overviewsShown = 0;
export function noteOverviewShown(): () => void {
  overviewsShown += 1;
  return () => {
    overviewsShown -= 1;
  };
}
export const isOverviewShown = (): boolean => overviewsShown > 0;

/** Opens the Overview on Insights (its command toggles - only when it is not up). */
export function openInsights(): void {
  if (!getBuiltinTools().insights) return;
  setInsightsMode({ mode: 'insights' });
  if (!isOverviewShown()) withActiveWorkspace((a) => a.runCommand('toggle-overview'));
}
