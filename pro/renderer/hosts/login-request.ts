import { useSyncExternalStore } from 'react';

/**
 * Which host's login tab is showing:
 * ssh needs the user - a password, a key passphrase, MFA or a new host
 * key - so a visible terminal runs the real `ssh` for them. Asked by main
 * (`hosts:login`) or by the Add host dialog when a host reads `needs-login`;
 * HostLoginHost (components/hosts) shows it.
 */
/** What the login run prints once ssh got through (main/hosts/ssh-argv.ts › LOGIN_OK). */
export const LOGIN_OK = 'double0-ok';

/** The login terminal's pty id - a plain local shell running the ssh line. */
export const loginPtyId = (hostId: string): string => `host-login:${hostId}`;

let current: string | null = null;
const listeners = new Set<() => void>();

export function requestHostLogin(hostId: string): void {
  if (current === hostId) return;
  current = hostId;
  for (const l of listeners) l();
}

export function clearHostLogin(hostId: string): void {
  if (current !== hostId) return;
  current = null;
  for (const l of listeners) l();
}

/** The host whose login tab this window shows, or null. */
export function currentHostLogin(): string | null {
  return current;
}

export function useHostLoginRequest(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
