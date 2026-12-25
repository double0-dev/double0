import { useSyncExternalStore } from 'react';
import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import type { GlanceResult } from '../../main/usage-insights/schema';
import { getBuiltinTools, subscribeBuiltinTools } from '../builtin-tools/settings';
import { buildAttribution, type Attribution } from './insights-model';

/**
 * The small usage answer every surface outside Insights reads
 * (2026-12-02): each session's cost on its
 * sidebar row, today's spend in the status bar, the budgets and the Monday
 * summary. One store per window, asked again whenever an index pass lands -
 * never before the run's first pass (main answers null then), so a launch
 * starts no worker.
 */
type GlanceState = { glance: GlanceResult | null; attribution: Attribution | null };

let state: GlanceState = { glance: null, attribution: null };
const listeners = new Set<() => void>();
const glanceListeners = new Set<(s: GlanceState) => void>();
let connected = false;
let lastPass: number | null = null;
let asking = false;
let offTools: (() => void) | null = null;

function set(next: GlanceState): void {
  state = next;
  for (const l of listeners) l();
  for (const l of glanceListeners) l(next);
}

export async function refreshGlance(): Promise<void> {
  const bridge = window.api?.insights;
  if (!bridge || asking || !getBuiltinTools().insights) return;
  asking = true;
  try {
    const attribution = buildAttribution(
      projectsCollection.toArray,
      agentSessionsCollection.toArray,
    );
    const reply = await bridge.glance({
      roots: attribution.roots,
      include: null,
      period: '7d',
      sessionKeys: attribution.sessionKeys,
    });
    // A failed answer keeps what was shown; never a wrong shape.
    if (!reply || !('glance' in reply) || !reply.glance) return;
    // Turned off while the answer was on its way.
    if (!getBuiltinTools().insights) return;
    set({ glance: reply.glance, attribution });
  } catch {
    // Asked again at the next pass.
  } finally {
    asking = false;
  }
}

function connect(): void {
  if (connected) return;
  const bridge = window.api?.insights;
  if (!bridge) return;
  connected = true;
  // Usage insights turned off: every cost goes at once; back on, asked again.
  let wasOn = getBuiltinTools().insights;
  offTools = subscribeBuiltinTools(({ insights }) => {
    if (insights === wasOn) return;
    wasOn = insights;
    if (!insights) {
      lastPass = null;
      set({ glance: null, attribution: null });
    } else void refreshGlance();
  });
  const onStatus = (s: { state?: string; lastIndexed?: number | null } | null): void => {
    if (!s || s.state !== 'idle' || s.lastIndexed == null || s.lastIndexed === lastPass) return;
    lastPass = s.lastIndexed;
    void refreshGlance();
  };
  bridge.onChanged(onStatus);
  void bridge.status().then(onStatus);
}

function subscribe(listener: () => void): () => void {
  connect();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGlance(): GlanceState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Every new answer (budgets and the weekly summary check on it). */
export function onGlance(listener: (s: GlanceState) => void): () => void {
  connect();
  glanceListeners.add(listener);
  return () => glanceListeners.delete(listener);
}

/** One session's cost, or null while unknown (no pass yet, or no usage attributed to it). */
export function useSessionCost(sessionId: string): { cost: number; today: number } | null {
  return useSyncExternalStore(subscribe, () => {
    const s = state.glance?.sessions[sessionId];
    return s ? sessionCostCache(sessionId, s.cost, s.today) : null;
  });
}

// useSyncExternalStore wants a stable snapshot per value.
const costCache = new Map<string, { cost: number; today: number }>();
function sessionCostCache(
  id: string,
  cost: number,
  today: number,
): { cost: number; today: number } {
  const hit = costCache.get(id);
  if (hit && hit.cost === cost && hit.today === today) return hit;
  const next = { cost, today };
  costCache.set(id, next);
  return next;
}

/** Tests: start over. */
export function resetGlanceForTest(): void {
  state = { glance: null, attribution: null };
  connected = false;
  offTools?.();
  offTools = null;
  lastPass = null;
  asking = false;
  costCache.clear();
  listeners.clear();
  glanceListeners.clear();
}
