import { useSyncExternalStore } from 'react';

/**
 * How many of each session's commands run right now, published by its dock
 * (which polls its shells) and read by the rail's play button for its dot.
 * Renderer memory: the dock is mounted for every open session view, hidden
 * or not, so the count stays current while the panel is closed.
 */
const counts = new Map<string, number>();
const listeners = new Set<() => void>();

export function setRunningCommands(sessionId: string, count: number): void {
  if ((counts.get(sessionId) ?? 0) === count) return;
  if (count > 0) counts.set(sessionId, count);
  else counts.delete(sessionId);
  for (const l of listeners) l();
}

export function runningCommands(sessionId: string | null | undefined): number {
  return sessionId ? (counts.get(sessionId) ?? 0) : 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRunningCommands(sessionId: string | null | undefined): number {
  return useSyncExternalStore(subscribe, () => runningCommands(sessionId));
}

export function resetRunningCommandsForTests(): void {
  counts.clear();
}
