// A one-shot request to focus the Changes commit-summary input, fired by the
// "Stage & commit" shortcut. The commit panel mounts asynchronously when the
// Changes overlay opens, so the request is sticky: if nothing is listening yet
// (the panel is still mounting), it's consumed on the panel's next mount.

const FOCUS_COMMIT_EVENT = 'double0-focus-commit';
let pending = false;

export function requestCommitFocus(): void {
  pending = true;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(FOCUS_COMMIT_EVENT));
}

/** True (and clears the flag) when a focus request is outstanding. */
export function consumeCommitFocusRequest(): boolean {
  if (!pending) return false;
  pending = false;
  return true;
}

export function onCommitFocusRequest(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(FOCUS_COMMIT_EVENT, handler);
  return () => window.removeEventListener(FOCUS_COMMIT_EVENT, handler);
}
