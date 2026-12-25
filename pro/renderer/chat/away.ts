import type { AgentSession } from '@renderer/lib/collections';
import { signalStatusChange } from '../notifications/notifications';

type SessionStatus = AgentSession['status'];

const STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'active',
  'needs-input',
  'finished',
  'done',
  'archived',
]);

let asked = false;

/**
 * The alerts for what chat agents did while the app was closed:
 * main reconciles the rows at launch and
 * hands the main window the changes worth an alert, once. Raised through the
 * same path a live change takes (signalStatusChange - the user's settings,
 * the cooldown, nothing for a session on screen). Asked at most once per
 * window load - StrictMode's double effect must not spend the report twice.
 */
export function raiseAwayAlerts(): void {
  if (asked) return;
  asked = true;
  const raise = (changes: Array<{ sessionId: string; prev: string; next: string }>): void => {
    for (const c of changes) {
      if (!STATUSES.has(c.prev) || !STATUSES.has(c.next)) continue;
      signalStatusChange(c.sessionId, c.prev as SessionStatus, c.next as SessionStatus);
    }
  };
  // A remote host's chats are read when it first connects - after the report
  // was spent, they come on their own.
  window.api?.chat?.onAwayLate?.(raise);
  void window.api?.chat
    ?.awayReport?.()
    .then(raise)
    .catch(() => undefined);
}

/** Test seam. */
export function resetAwayAlertsForTests(): void {
  asked = false;
}
