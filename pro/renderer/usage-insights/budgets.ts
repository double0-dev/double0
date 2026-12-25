import { useSyncExternalStore } from 'react';
import type { GlanceResult } from '../../main/usage-insights/schema';
import type { Attribution } from './insights-model';

/**
 * Weekly budgets per project and the alerts they raise
 * (2026-12-02). A budget is USD per
 * calendar week (Monday on), API-equivalent; crossing 80 % and 100 % warns
 * once each per week. Machine-local: the spend it measures is this
 * computer's logs (`double0-insights-budgets`), and so is the memory of what
 * was already said (`double0-insights-alerts`).
 */
export const BUDGETS_KEY = 'double0-insights-budgets';
export const ALERTS_KEY = 'double0-insights-alerts';

export type Budgets = Record<string, number>;

const read = <T>(key: string, fallback: T): T => {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
};

/** Positive finite amounts only - anything else is no budget. */
export function decodeBudgets(raw: unknown): Budgets {
  const out: Budgets = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>))
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[id] = v;
  return out;
}

let budgets: Budgets | null = null;
const listeners = new Set<() => void>();
const current = (): Budgets => (budgets ??= decodeBudgets(read(BUDGETS_KEY, {})));

if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key !== BUDGETS_KEY) return;
    budgets = null;
    for (const l of listeners) l();
  });

export function setBudget(projectId: string, usd: number | null): void {
  const next = { ...current() };
  if (usd == null || !(usd > 0)) delete next[projectId];
  else next[projectId] = Math.round(usd * 100) / 100;
  budgets = next;
  try {
    window.localStorage.setItem(BUDGETS_KEY, JSON.stringify(next));
  } catch {
    // Kept for this window's life.
  }
  for (const l of listeners) l();
}

export function useBudgets(): Budgets {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, current);
}

export const getBudgets = current;

/** This week's spend per listed project, from the glance's per-key costs. */
export function weekSpend(glance: GlanceResult, a: Attribution): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, cost] of Object.entries(glance.week)) {
    const project = a.projectOf.get(key);
    if (project) out[project] = (out[project] ?? 0) + cost;
  }
  return out;
}

export type BudgetAlert = { projectId: string; level: 80 | 100; spent: number; budget: number };

/**
 * The thresholds crossed this week that were not said yet. `said` holds
 * `<week>:<project>:<level>`; reaching 100 % at once says only 100.
 */
export function budgetAlerts(
  spend: Record<string, number>,
  budgetsNow: Budgets,
  week: string,
  said: ReadonlySet<string>,
): BudgetAlert[] {
  const out: BudgetAlert[] = [];
  for (const [projectId, budget] of Object.entries(budgetsNow)) {
    const spent = spend[projectId] ?? 0;
    const level: 80 | 100 | null = spent >= budget ? 100 : spent >= budget * 0.8 ? 80 : null;
    if (!level) continue;
    const id = `${week}:${projectId}:${level}`;
    if (said.has(id)) continue;
    out.push({ projectId, level, spent, budget });
  }
  return out;
}

/** What was already said: a set of ids, trimmed to the last few weeks. */
export function readSaid(): Set<string> {
  const raw = read<{ said?: unknown }>(ALERTS_KEY, {});
  return new Set(
    Array.isArray(raw.said) ? raw.said.filter((s): s is string => typeof s === 'string') : [],
  );
}

export function writeSaid(said: Set<string>, keepFrom: string): void {
  const kept = [...said].filter((s) => s.slice(0, 10) >= keepFrom);
  try {
    const raw = read<Record<string, unknown>>(ALERTS_KEY, {});
    window.localStorage.setItem(ALERTS_KEY, JSON.stringify({ ...raw, said: kept }));
  } catch {
    // Said again next time, at worst.
  }
}

/** The Monday summary: said once per week, the first answer on or after Monday. */
export function readSummarySaid(): string | null {
  const raw = read<{ summary?: unknown }>(ALERTS_KEY, {});
  return typeof raw.summary === 'string' ? raw.summary : null;
}

export function writeSummarySaid(week: string): void {
  try {
    const raw = read<Record<string, unknown>>(ALERTS_KEY, {});
    window.localStorage.setItem(ALERTS_KEY, JSON.stringify({ ...raw, summary: week }));
  } catch {
    // Said again next time, at worst.
  }
}
