// The per-session review: diff comments waiting to go to the agent as one
// prompt. In memory only, by design -
// gone on Send / Clear, when the session is archived or deleted, and when the
// app quits; nothing to clean up. Per window: a detached window keeps its own.

import { useSyncExternalStore } from 'react';
import { chatActions } from '../chat/chat-store';
import { agentSessionsCollection } from '@renderer/lib/collections';
import { formatReviewPrompt, type ReviewComment } from './review-prompt';
import {
  recentFocusedTabs,
  resolveReviewTarget,
  type ReviewTarget,
} from '@renderer/lib/review/review-target';
import { isAgentPty } from '@renderer/lib/session/status';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';

export type SessionReview = {
  comments: readonly ReviewComment[];
  /** A send is in flight - Send stays disabled so a double click can't repeat it. */
  sending: boolean;
  /** Why the last send failed (main's words), until the next send or edit. */
  error: string | null;
};

export type SendResult = { ok: true } | { error: string };

const EMPTY: SessionReview = { comments: [], sending: false, error: null };

let snapshot: ReadonlyMap<string, SessionReview> = new Map();
const listeners = new Set<() => void>();
let nextId = 0;

function write(sessionId: string, next: SessionReview | null): void {
  const map = new Map(snapshot);
  if (next === null || (next.comments.length === 0 && !next.sending && !next.error)) {
    map.delete(sessionId);
  } else {
    map.set(sessionId, next);
  }
  snapshot = map;
  for (const l of listeners) l();
}

function patch(sessionId: string, change: Partial<SessionReview>): void {
  write(sessionId, { ...(snapshot.get(sessionId) ?? EMPTY), ...change });
}

// Archiving or deleting a session drops its review. Subscribed on the first
// comment, not at import, so tests and windows that never comment stay quiet.
let watching = false;
function watchSessions(): void {
  if (watching) return;
  watching = true;
  agentSessionsCollection.subscribeChanges?.((changes) => {
    for (const change of changes) {
      if (!snapshot.has(String(change.key))) continue;
      if (change.type === 'delete' || change.value.status === 'archived') {
        write(String(change.key), null);
      }
    }
  });
}

export function getSessionReview(sessionId: string): SessionReview {
  return snapshot.get(sessionId) ?? EMPTY;
}

export function subscribeReviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSessionReview(sessionId: string | null): SessionReview {
  return useSyncExternalStore(subscribeReviews, () =>
    sessionId ? (snapshot.get(sessionId) ?? EMPTY) : EMPTY,
  );
}

/** A fresh comment id (unique within this window's lifetime). */
export function newCommentId(): string {
  nextId += 1;
  return `c${nextId}`;
}

export function addReviewComment(sessionId: string, comment: ReviewComment): void {
  watchSessions();
  const review = getSessionReview(sessionId);
  patch(sessionId, { comments: [...review.comments, comment], error: null });
}

export function removeReviewComment(sessionId: string, id: string): void {
  const review = getSessionReview(sessionId);
  patch(sessionId, { comments: review.comments.filter((c) => c.id !== id), error: null });
}

export function clearReview(sessionId: string): void {
  const review = getSessionReview(sessionId);
  // A send in flight keeps its flag; only what it was sending goes on success.
  write(sessionId, review.sending ? { ...review, comments: [], error: null } : null);
}

/** Who a send goes to right now - read live, as tabs open, close and focus. */
export function reviewTarget(
  sessionId: string,
  layout: WorkspaceLayout | null,
): ReviewTarget | null {
  return resolveReviewTarget(
    sessionId,
    layout,
    agentSessionsCollection.get(sessionId)?.runtime,
    recentFocusedTabs(sessionId),
    isAgentPty,
  );
}

async function deliver(
  sessionId: string,
  layout: WorkspaceLayout | null,
  comments: ReviewComment[],
): Promise<SendResult> {
  const target = reviewTarget(sessionId, layout);
  if (!target) return { error: 'No agent in this session.' };
  try {
    const res = await chatActions.prompt(target.key, formatReviewPrompt(comments));
    return res?.ok ? { ok: true } : { error: res?.error || 'The agent did not take the comments.' };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Send the whole review as one prompt. On success exactly the comments that
 * went are dropped (one added while it was in flight stays); on failure all
 * stay, with the reason shown in the review bar.
 */
export async function sendReview(
  sessionId: string,
  layout: WorkspaceLayout | null,
): Promise<SendResult> {
  const review = getSessionReview(sessionId);
  // Shown in the review bar too: ⇧⌘↩ adds a comment and sends in one go,
  // and a send already in flight must not swallow it silently.
  if (review.sending) {
    patch(sessionId, { error: 'Already sending - send again once it is through.' });
    return { error: 'Already sending.' };
  }
  if (review.comments.length === 0) return { error: 'Nothing to send.' };
  const sent = new Set(review.comments.map((c) => c.id));
  patch(sessionId, { sending: true, error: null });
  const res = await deliver(sessionId, layout, [...review.comments]);
  const now = getSessionReview(sessionId);
  patch(sessionId, {
    sending: false,
    comments: 'ok' in res ? now.comments.filter((c) => !sent.has(c.id)) : now.comments,
    error: 'error' in res ? res.error : null,
  });
  return res;
}

/**
 * "Send now" from a composer: this one comment alone, past the review. Shares
 * the review's in-flight flag - two prompts typed into one CLI at once would
 * interleave (main checks the agent before it types, and both would pass).
 */
export async function sendSingleComment(
  sessionId: string,
  layout: WorkspaceLayout | null,
  comment: ReviewComment,
): Promise<SendResult> {
  if (getSessionReview(sessionId).sending) return { error: 'Already sending.' };
  patch(sessionId, { sending: true, error: null });
  const res = await deliver(sessionId, layout, [comment]);
  patch(sessionId, { sending: false });
  return res;
}

/**
 * Send a prompt that is not a diff review - review threads, a failing job's
 * log - to the session's agent, sharing the review's in-flight flag so two
 * prompts never interleave in one CLI.
 */
export async function sendTextToAgent(
  sessionId: string,
  layout: WorkspaceLayout | null,
  text: string,
): Promise<SendResult> {
  if (getSessionReview(sessionId).sending) return { error: 'Already sending.' };
  const target = reviewTarget(sessionId, layout);
  if (!target) return { error: 'No agent in this session.' };
  patch(sessionId, { sending: true, error: null });
  try {
    const res = await chatActions.prompt(target.key, text);
    return res?.ok ? { ok: true } : { error: res?.error || 'The agent did not take it.' };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    patch(sessionId, { sending: false });
  }
}

/** Tests only: forget every review. */
export function resetReviewsForTests(): void {
  snapshot = new Map();
  nextId = 0;
}
