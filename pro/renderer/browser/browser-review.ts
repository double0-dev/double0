// The per-session browser review: picked elements, screenshots and console
// errors waiting to go to the agent as one prompt.
// The same contract as the diff review (lib/review/review-store.ts):
// in memory only, gone on Send / Clear, when the session is archived or deleted
// and when the app quits; a send in flight blocks another; a success drops
// exactly what it carried. Kept apart from the diff review - two trays, two prompts.

import { useSyncExternalStore } from 'react';
import { chatAcceptsImages, chatActions } from '../chat/chat-store';
import { agentSessionsCollection } from '@renderer/lib/collections';
import { reviewTarget } from '../changes/review-store';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { formatBrowserPrompt, type BrowserReviewItem, type ReviewContext } from './element-prompt';

export type BrowserReview = {
  items: readonly BrowserReviewItem[];
  sending: boolean;
  /** Why the last send failed (main's words), until the next send or edit. */
  error: string | null;
};

export type SendResult = { ok: true } | { error: string };

/** What one prompt may carry - main refuses more (chat-ipc.ts › parseImages). */
const MAX_IMAGES = 8;

const EMPTY: BrowserReview = { items: [], sending: false, error: null };

let snapshot: ReadonlyMap<string, BrowserReview> = new Map();
const listeners = new Set<() => void>();
let nextId = 0;

function write(sessionId: string, next: BrowserReview | null): void {
  const map = new Map(snapshot);
  if (next === null || (next.items.length === 0 && !next.sending && !next.error))
    map.delete(sessionId);
  else map.set(sessionId, next);
  snapshot = map;
  for (const l of listeners) l();
}

function patch(sessionId: string, change: Partial<BrowserReview>): void {
  write(sessionId, { ...(snapshot.get(sessionId) ?? EMPTY), ...change });
}

let watching = false;
function watchSessions(): void {
  if (watching) return;
  watching = true;
  agentSessionsCollection.subscribeChanges?.((changes) => {
    for (const change of changes) {
      if (!snapshot.has(String(change.key))) continue;
      if (change.type === 'delete' || change.value.status === 'archived')
        write(String(change.key), null);
    }
  });
}

export function getBrowserReview(sessionId: string): BrowserReview {
  return snapshot.get(sessionId) ?? EMPTY;
}

export function subscribeBrowserReviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBrowserReview(sessionId: string | null): BrowserReview {
  return useSyncExternalStore(subscribeBrowserReviews, () =>
    sessionId ? (snapshot.get(sessionId) ?? EMPTY) : EMPTY,
  );
}

export function newReviewItemId(): string {
  nextId += 1;
  return `b${nextId}`;
}

export function addBrowserReviewItem(sessionId: string, item: BrowserReviewItem): void {
  watchSessions();
  const review = getBrowserReview(sessionId);
  patch(sessionId, { items: [...review.items, item], error: null });
}

export function updateBrowserReviewComment(sessionId: string, id: string, comment: string): void {
  const review = getBrowserReview(sessionId);
  patch(sessionId, {
    items: review.items.map((i) => (i.id === id ? { ...i, comment } : i)),
    error: null,
  });
}

export function removeBrowserReviewItem(sessionId: string, id: string): void {
  const review = getBrowserReview(sessionId);
  patch(sessionId, { items: review.items.filter((i) => i.id !== id), error: null });
}

export function clearBrowserReview(sessionId: string): void {
  const review = getBrowserReview(sessionId);
  write(sessionId, review.sending ? { ...review, items: [], error: null } : null);
}

/** The refusal of an agent with no image support (acp-chat.ts). */
const NO_IMAGES = /doesn't accept images/i;

async function deliver(
  sessionId: string,
  layout: WorkspaceLayout | null,
  items: BrowserReviewItem[],
  agentFolder: string | null,
  context: ReviewContext,
): Promise<SendResult> {
  const target = reviewTarget(sessionId, layout);
  if (!target) return { error: 'No agent in this session.' };
  const { text, images } = formatBrowserPrompt(items, agentFolder, context);
  if (images.length > MAX_IMAGES) return { error: `At most ${MAX_IMAGES} screenshots per send.` };
  // An agent that takes no images still gets the text; the [image N] notes
  // then point at nothing, so they go too.
  const send = async (withImages: boolean): Promise<SendResult> => {
    const body = withImages ? text : text.replace(/ \[image \d+\]/g, '');
    try {
      const res = await chatActions.prompt(
        target.key,
        body,
        withImages ? images.map((data) => ({ mimeType: 'image/png', data })) : [],
      );
      return res?.ok ? { ok: true } : { error: res?.error || 'The agent did not take the review.' };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };
  const withImages = images.length > 0 && chatAcceptsImages(target.key);
  const res = await send(withImages);
  // Unknown support (no view of that chat loaded here yet) is taken as yes:
  // an agent that turns the screenshots down gets the text alone
  // (review, 2026-10-06).
  if (withImages && 'error' in res && NO_IMAGES.test(res.error)) return send(false);
  return res;
}

/** Send the whole review as one prompt (see the file comment for the contract). */
export async function sendBrowserReview(
  sessionId: string,
  layout: WorkspaceLayout | null,
  agentFolder: string | null,
  context: ReviewContext,
): Promise<SendResult> {
  const review = getBrowserReview(sessionId);
  if (review.sending) return { error: 'Already sending.' };
  if (review.items.length === 0) return { error: 'Nothing to send.' };
  const sent = new Set(review.items.map((i) => i.id));
  patch(sessionId, { sending: true, error: null });
  const res = await deliver(sessionId, layout, [...review.items], agentFolder, context);
  const now = getBrowserReview(sessionId);
  patch(sessionId, {
    sending: false,
    items: 'ok' in res ? now.items.filter((i) => !sent.has(i.id)) : now.items,
    error: 'error' in res ? res.error : null,
  });
  return res;
}

/** Send one item alone, past the review ("Send now"). Shares the in-flight flag. */
export async function sendBrowserItem(
  sessionId: string,
  layout: WorkspaceLayout | null,
  item: BrowserReviewItem,
  agentFolder: string | null,
  context: ReviewContext,
): Promise<SendResult> {
  if (getBrowserReview(sessionId).sending) return { error: 'Already sending.' };
  patch(sessionId, { sending: true, error: null });
  const res = await deliver(sessionId, layout, [item], agentFolder, context);
  patch(sessionId, { sending: false, error: 'error' in res ? res.error : null });
  return res;
}

/** Tests only. */
export function resetBrowserReviewsForTests(): void {
  snapshot = new Map();
  nextId = 0;
}
