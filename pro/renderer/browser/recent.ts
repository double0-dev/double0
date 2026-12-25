// URLs browser tabs visited lately, for the new-tab page.
// Per install (MACHINE_LOCAL): addresses of this machine's dev servers.

import { useSyncExternalStore } from 'react';
import { storableUrl } from '@renderer/lib/url';

const KEY = 'double0-browser-recent';
const MAX = 8;

function read(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter((u): u is string => typeof u === 'string').slice(0, MAX)
      : [];
  } catch {
    return [];
  }
}

let snapshot: readonly string[] | null = null;
const listeners = new Set<() => void>();

function current(): readonly string[] {
  if (snapshot === null) snapshot = read();
  return snapshot;
}

/** Remember a page a tab committed (newest first, one entry per URL). */
export function rememberVisit(visited: string): void {
  if (!/^https?:\/\//.test(visited)) return;
  const url = storableUrl(visited);
  const next = [url, ...current().filter((u) => u !== url)].slice(0, MAX);
  snapshot = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked - the list just stays in memory.
  }
  for (const l of listeners) l();
}

export function useRecentUrls(): readonly string[] {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, current);
}

/** Tests only. */
export function resetRecentForTests(): void {
  snapshot = null;
}
