// The comment being written on a diff, per session.
// Kept here rather than in the diff view's state: the session-changes drawer
// unmounts a file's diff when another file is expanded (or the agent's edits
// drop it from the list), and a half-typed comment went with it (review,
// 2026-10-06). One composer per session, as before - it still only shows on
// the file and comparison it was opened on.

import { useCallback, useSyncExternalStore } from 'react';
import type { Draft } from './diff-comments';

let drafts: ReadonlyMap<string, Draft> = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getReviewDraft(sessionId: string): Draft | null {
  return drafts.get(sessionId) ?? null;
}

export function setReviewDraft(
  sessionId: string,
  next: Draft | null | ((current: Draft | null) => Draft | null),
): void {
  const current = drafts.get(sessionId) ?? null;
  const value = typeof next === 'function' ? next(current) : next;
  if (value === current) return;
  const map = new Map(drafts);
  if (value) map.set(sessionId, value);
  else map.delete(sessionId);
  drafts = map;
  for (const l of listeners) l();
}

/** `useState`, but surviving the diff view's unmount. Null session: local to nothing. */
export function useReviewDraft(
  sessionId: string | null,
): [Draft | null, (next: Draft | null | ((current: Draft | null) => Draft | null)) => void] {
  const draft = useSyncExternalStore(subscribe, () =>
    sessionId ? (drafts.get(sessionId) ?? null) : null,
  );
  const set = useCallback(
    (next: Draft | null | ((current: Draft | null) => Draft | null)) => {
      if (sessionId) setReviewDraft(sessionId, next);
    },
    [sessionId],
  );
  return [draft, set];
}

/** Tests only. */
export function resetReviewDraftsForTests(): void {
  drafts = new Map();
}
