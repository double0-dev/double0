import { useSyncExternalStore } from 'react';
import type { UsageSnapshot } from '../../main/usage/agent-usage-model';

/**
 * Renderer mirror of main's usage snapshot (pro/main/usage/agent-usage.ts): every
 * Claude Code / Codex account seen, its last known limit windows, and which
 * account each pty's agent runs under. Pulled once on first use, then pushed
 * whole on every change - the status bar item reads it through
 * `useUsageSnapshot()`.
 */

export type {
  UsageAccount,
  UsageProvider,
  UsageSnapshot,
  UsageWindow,
} from '../../main/usage/agent-usage-model';

const EMPTY: UsageSnapshot = { accounts: [], ptys: {} };

let snapshot: UsageSnapshot = EMPTY;
let primed = false;
const listeners = new Set<() => void>();

/**
 * A snapshot from main, or nothing: an answer of another shape (an error)
 * taken for one crashed the window at launch (2026-11-18).
 */
function isSnapshot(value: unknown): value is UsageSnapshot {
  if (!value || typeof value !== 'object') return false;
  const v = value as { accounts?: unknown; ptys?: unknown };
  return Array.isArray(v.accounts) && !!v.ptys && typeof v.ptys === 'object';
}

function set(next: UsageSnapshot): void {
  snapshot = next;
  for (const l of listeners) l();
}

/** Connect to the bridge on the first subscriber (no-op without window.api). */
function prime(): void {
  if (primed) return;
  primed = true;
  const bridge = window.api?.usage;
  if (!bridge) return;
  // Subscribe first, then ask: a push that lands while the answer is in flight
  // is newer, and the late answer must not roll it back.
  let pushed = false;
  bridge.onChanged((s) => {
    if (!isSnapshot(s)) return;
    pushed = true;
    set(s);
  });
  void bridge.get().then((s) => {
    if (isSnapshot(s) && !pushed) set(s);
  });
}

function subscribe(listener: () => void): () => void {
  prime();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getUsageSnapshot(): UsageSnapshot {
  prime();
  return snapshot;
}

export function useUsageSnapshot(): UsageSnapshot {
  return useSyncExternalStore(subscribe, getUsageSnapshot, () => EMPTY);
}

/**
 * Ask main to re-read the captures and Codex (`force` skips its one-minute
 * throttle). Resolves once the answers are in; the new snapshot arrives through
 * the push as well, so callers only await it for a spinner.
 */
export async function refreshUsage(force = false): Promise<void> {
  const next: unknown = await window.api?.usage?.refresh({ force });
  if (isSnapshot(next)) set(next);
}
