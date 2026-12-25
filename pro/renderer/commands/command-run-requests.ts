/**
 * Hands a "run this command" request from outside a session's Commands dock
 * (the Search Everywhere palette, through the active workspace) to that dock.
 * The dock stays mounted while hidden, so its listener is normally there; a
 * request that lands before one is (a session still mounting) waits for it.
 */

/** What the dock runs - core vocabulary (lib/search/run-request.ts). */
import type { CommandRunRequest } from '@renderer/lib/search/run-request';
export type { CommandRunRequest };

const listeners = new Map<string, (req: CommandRunRequest) => void>();
const pending = new Map<string, CommandRunRequest>();

/** Ask `sessionId`'s dock to run `req` - at once, or as soon as it listens. */
export function requestCommandRun(sessionId: string, req: CommandRunRequest): void {
  const listener = listeners.get(sessionId);
  if (listener) listener(req);
  else pending.set(sessionId, req);
}

/** The dock's side: take requests for `sessionId`, a waiting one first. */
export function onCommandRunRequest(
  sessionId: string,
  listener: (req: CommandRunRequest) => void,
): () => void {
  listeners.set(sessionId, listener);
  const waiting = pending.get(sessionId);
  if (waiting) {
    pending.delete(sessionId);
    listener(waiting);
  }
  return () => {
    if (listeners.get(sessionId) === listener) listeners.delete(sessionId);
  };
}
