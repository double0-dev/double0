import { useSyncExternalStore } from 'react';
import { signInPtyId, type SignInKind } from '../../main/hosts/agent-sign-in';

/**
 * Which agent sign-in this window shows:
 * Settings › Hosts › Agents asks, `AgentSignInHost` (components/hosts) shows
 * it. One at a time per window; each request gets a fresh terminal id, so a
 * second sign-in never adopts the first one's shell.
 */
export type AgentSignInRequest = { hostId: string; kind: SignInKind; ptyId: string };

let current: AgentSignInRequest | null = null;
const listeners = new Set<() => void>();
const doneListeners = new Set<(hostId: string) => void>();

function nonce(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function requestAgentSignIn(hostId: string, kind: SignInKind): void {
  current = { hostId, kind, ptyId: signInPtyId(hostId, kind, nonce()) };
  for (const l of listeners) l();
}

/** The dialog closed: the host's agent list reads again. */
export function clearAgentSignIn(): void {
  const was = current;
  current = null;
  for (const l of listeners) l();
  if (was) for (const l of doneListeners) l(was.hostId);
}

export function onAgentSignInDone(listener: (hostId: string) => void): () => void {
  doneListeners.add(listener);
  return () => doneListeners.delete(listener);
}

export function useAgentSignInRequest(): AgentSignInRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
