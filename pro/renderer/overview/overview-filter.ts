import { useSyncExternalStore } from 'react';
import { EMPTY_OVERVIEW_FILTER, type OverviewFilter } from './overview';

/**
 * The Overview's filter, shared by its dock panel (which sets it) and its view
 * (which applies it). Window memory only: every session view mounts its own
 * panel and view, and a switch must not reset what the user picked; a restart
 * starts on "All sessions".
 */
let filter: OverviewFilter = EMPTY_OVERVIEW_FILTER;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getOverviewFilter(): OverviewFilter {
  return filter;
}

export function setOverviewFilter(patch: Partial<OverviewFilter>): void {
  filter = { ...filter, ...patch };
  for (const listener of listeners) listener();
}

export function resetOverviewFilter(): void {
  setOverviewFilter(EMPTY_OVERVIEW_FILTER);
}

export function useOverviewFilter(): OverviewFilter {
  return useSyncExternalStore(subscribe, getOverviewFilter);
}
