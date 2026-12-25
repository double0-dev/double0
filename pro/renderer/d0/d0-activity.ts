// The `d0` activity feed in the window:
// main pushes every entry to every window; the one that shows
// the entry's session raises a toast, Settings lists them all. Undo is the
// user's, through gated IPC.

import type { D0ActivityEntry } from '../../main/d0/d0-activity';
import type { D0ActivityItem } from '../../main/d0/d0-ipc';
import { agentNameOf, showsSession } from './d0-bridge';

export type { D0ActivityEntry };

export type D0Toast = { entry: D0ActivityEntry; agent: string };

/** How long a toast stays. */
export const TOAST_MS = 8000;
/** At most this many at once (the oldest goes). */
const MAX_TOASTS = 3;

let toasts: D0Toast[] = [];
const toastListeners = new Set<() => void>();
const feedListeners = new Set<
  (ev: { kind: 'added' | 'changed'; entry: D0ActivityEntry }) => void
>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let off: (() => void) | null = null;

function emitToasts(): void {
  for (const l of toastListeners) l();
}

export function dismissToast(id: string): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const next = toasts.filter((t) => t.entry.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emitToasts();
}

/**
 * One line for an entry: `Claude Code added the command "Dev server" on
 * build-box`; one of the user's rules did it: `Automation ran
 * "Test" after the session finished a turn`.
 */
export function activityLine(entry: D0ActivityEntry, agent: string): string {
  const who = entry.ruleId ? 'Automation' : agent;
  return `${who} ${entry.text}${entry.hostLabel ? ` on ${entry.hostLabel}` : ''}`;
}

/** Take one pushed event (exported for tests). */
export function takeActivity(ev: { kind: 'added' | 'changed'; entry: D0ActivityEntry }): void {
  for (const l of feedListeners) l(ev);
  if (ev.kind === 'changed') {
    if (ev.entry.undoneAt) dismissToast(ev.entry.id);
    return;
  }
  // Only the window that shows the session says what its agent did.
  if (!showsSession(ev.entry.sessionId)) return;
  toasts = [...toasts, { entry: ev.entry, agent: agentNameOf(ev.entry.ptyId) }].slice(-MAX_TOASTS);
  const id = ev.entry.id;
  timers.set(
    id,
    setTimeout(() => dismissToast(id), TOAST_MS),
  );
  emitToasts();
}

function install(): void {
  if (off) return;
  const api = window.api?.d0;
  if (!api?.onActivity) return;
  off = api.onActivity(takeActivity);
}

export function subscribeToasts(listener: () => void): () => void {
  install();
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

export function currentToasts(): D0Toast[] {
  return toasts;
}

/** Every pushed event (Settings' list re-reads on each). */
export function subscribeActivityFeed(
  listener: (ev: { kind: 'added' | 'changed'; entry: D0ActivityEntry }) => void,
): () => void {
  install();
  feedListeners.add(listener);
  return () => {
    feedListeners.delete(listener);
  };
}

/** Undo an entry; the error to show, or null when it went through. */
export async function undoActivity(id: string): Promise<string | null> {
  const r = await window.api?.d0?.undo(id);
  if (!r) return 'double0 did not answer.';
  return 'error' in r ? r.error : null;
}

/** Tests: drop every toast, timer and listener. */
export function resetD0ActivityForTest(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  toasts = [];
  toastListeners.clear();
  feedListeners.clear();
  off?.();
  off = null;
}

/** Entries shown at first and per "Show more". */
export const ACTIVITY_PAGE = 30;

/**
 * Undoable entries first (newest first among them), then the rest: an older
 * remove's Undo must not fall below the fold behind newer entries an agent
 * piled up. Pure.
 */
export function orderActivity(items: readonly D0ActivityItem[]): D0ActivityItem[] {
  return [...items.filter((e) => e.canUndo), ...items.filter((e) => !e.canUndo)];
}
