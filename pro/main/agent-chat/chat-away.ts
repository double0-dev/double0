/**
 * What happened to chat sessions while the app was closed:
 * their agents kept working in the session
 * daemon, but nobody wrote their rows. On launch the rows are compared with
 * what the daemon reports now. Pure, for tests - chat-session-row.ts writes the
 * result and chat-ipc.ts hands the alerts to the main window.
 */
import type { ChatStatus } from './acp-chat';

export type RowStatus = string;

export type AwayChange = {
  sessionId: string;
  /** The row's status as the app left it. */
  prev: RowStatus;
  /** What the row becomes. */
  next: RowStatus;
  /** Worth an alert, like the same change seen live would be. */
  alert: boolean;
};

/**
 * - busy at quit, no agent now (it died with the daemon, or the app ran
 *   in-process): idle - stale, nothing to tell;
 * - busy at quit, agent idle now: the turn ended while nobody watched - the
 *   unseen `finished` mark, and an alert;
 * - agent waiting on the user now: `needs-input`, and an alert unless the row
 *   already said so;
 * - agent working now: `active`.
 * Archived sessions are never moved (only the user does that).
 */
export function awayChanges(
  rows: Array<{ id: string; status: RowStatus }>,
  live: ReadonlyMap<string, ChatStatus>,
): AwayChange[] {
  const out: AwayChange[] = [];
  for (const { id, status: prev } of rows) {
    if (prev === 'archived') continue;
    const busy = prev === 'active' || prev === 'needs-input';
    const now = live.get(id);
    let next: RowStatus = prev;
    let alert = false;
    if (now === undefined) {
      if (busy) next = 'idle';
    } else if (now === 'idle') {
      if (busy) {
        next = 'finished';
        alert = true;
      }
    } else if (now === 'needs-input') {
      next = 'needs-input';
      alert = prev !== 'needs-input';
    } else {
      next = 'active';
    }
    if (next !== prev) out.push({ sessionId: id, prev, next, alert });
  }
  return out;
}
