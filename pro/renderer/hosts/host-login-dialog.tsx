import { useEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { disposePooledTerminal } from '@renderer/lib/terminal/pool';
import { startHostStatusFeed, useHostStatus } from '@renderer/lib/hosts/host-status';
import {
  LOGIN_OK,
  clearHostLogin,
  loginPtyId,
  requestHostLogin,
  useHostLoginRequest,
} from './login-request';
import { useHosts } from './hosts-store';
import { features } from './features';
import { isWindows } from '@renderer/lib/settings/keyboard-shortcuts';
import { TerminalView } from '@renderer/routes/_app/-components/workspace/terminal-view';

/**
 * Mounted once in the `_app` layout: main's "ssh needs the user for this
 * host" (`hosts:login`) and the Add host dialog's `needs-login` both land
 * here and show the login terminal.
 */
export function HostLoginHost() {
  const hostId = useHostLoginRequest();
  useEffect(() => {
    if (!features.remoteSessions || !window.api?.hosts) return;
    startHostStatusFeed();
    return window.api.hosts.onLoginNeeded((id) => requestHostLogin(id));
  }, []);
  if (!features.remoteSessions || !hostId) return null;
  return <HostLoginDialog key={hostId} hostId={hostId} />;
}

/**
 * The first connect / re-login:
 * a terminal running the user's real `ssh`, so passwords, key passphrases,
 * MFA and the host-key question work as in any terminal. On macOS and Linux
 * that run becomes the shared master connection; once it prints `double0-ok`
 * the bridge is asked to connect through it, and the dialog closes when the
 * host reads connected (the local ssh client goes with the terminal - the
 * master stays). Windows' ssh keeps no master: the tab only settles the host
 * key there, and a sign-in that still needs the user afterwards is an error
 * shown here (host-manager.ts › signInNotReusable), never another tab.
 */
export function HostLoginDialog({ hostId }: { hostId: string }) {
  const host = useHosts().find((h) => h.id === hostId);
  const status = useHostStatus(hostId);
  const [command, setCommand] = useState<string | null>(null);
  const ptyId = loginPtyId(hostId);
  const asked = useRef(false);

  useEffect(() => {
    let live = true;
    void window.api?.hosts?.loginCommand(hostId).then((line) => {
      // Typed into a terminal as its start command: only ever a line.
      if (live) setCommand(typeof line === 'string' ? line : null);
    });
    return () => {
      live = false;
    };
  }, [hostId]);

  useEffect(() => {
    if (!command) return;
    let tail = '';
    return window.api?.terminal?.onActivity(ptyId, (data) => {
      tail = (tail + data).slice(-256);
      if (!asked.current && tail.includes(LOGIN_OK)) {
        asked.current = true;
        void window.api?.hosts?.connect(hostId, { afterLogin: true });
      }
    });
  }, [command, hostId, ptyId]);

  const close = (): void => {
    disposePooledTerminal(ptyId);
    void window.api?.hosts?.loginClosed(hostId);
    clearHostLogin(hostId);
  };

  useEffect(() => {
    if (status?.state === 'connected') close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- close is stable per hostId
  }, [status?.state]);

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      {/* No fractional translate: a canvas placed by one blurs (CLAUDE.md). */}
      <DialogContent className="left-0 right-0 top-[12vh] mx-auto max-w-[720px] translate-x-0 translate-y-0">
        <DialogHeader>
          <DialogTitle>Connect to {host?.label ?? 'the server'}</DialogTitle>
          <DialogDescription>
            {isWindows
              ? "Answer ssh here - the server's fingerprint, a password or a key passphrase. ssh on this computer cannot reuse a sign-in, so later connections need a key it can use without asking (in the ssh agent, or the server's own key)."
              : "Answer ssh here - a password, a key passphrase or the server's fingerprint. Once it gets through, later connections reuse this sign-in."}
          </DialogDescription>
        </DialogHeader>
        <div className="h-[320px] overflow-hidden rounded-md border border-border bg-background p-1">
          {command ? (
            <TerminalView ptyId={ptyId} cwd={null} initialCommand={command} className="size-full" />
          ) : null}
        </div>
        {status?.state === 'error' && status.message && (
          <p
            role="alert"
            className="text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive"
          >
            {status.message}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
