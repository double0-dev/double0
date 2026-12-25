import { useEffect, useRef, useState } from 'react';
import { Download, KeyRound, Loader2 } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { RemoteFolderPicker } from './remote-folder-picker';
import { cloneProgressText, hostCloneBridge, type CloneProgress } from './host-clone';
import { useHostStatus, waitForHostStatus } from '@renderer/lib/hosts/host-status';
import { addHostProject, tildePath } from './host-projects';
import { matchOf, repoFolderOf, repoNameOf, type ScannedFolder } from './siblings';
import { getHost, updateHost } from './hosts-store';
import { isWindows } from '@renderer/lib/settings/keyboard-shortcuts';
import { cn } from '@renderer/lib/utils';

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

const LINK =
  'font-medium text-foreground-muted underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:underline disabled:pointer-events-none disabled:opacity-50';

/**
 * Getting a repository onto a host that has no project for it: one
 * sentence and one action (redesigned 2026-11-01: six buttons and an Options
 * panel with no way back read as a maze):
 *
 * - The bounded look for a clone already there (user decision U5) runs by
 *   itself; one exact match is used at once, a `possible` one is offered.
 * - Otherwise: "acme/x isn't on build-box yet." + [Clone to ~/src/x], with two
 *   quiet links - "Change folder" (where the clone goes) and "Use existing"
 *   (a folder already there). Both open the folder picker, which has its own
 *   Cancel. The clone is over ssh (`repos:cloneFromProject` - main reads the
 *   origin from `sourceFolder` itself, the renderer never sends a URL).
 * - A clone the server's own keys cannot read offers, once, to forward this
 *   computer's ssh agent (the host's switch, said plainly what it allows) and
 *   clones again once the forward is live.
 *
 * Each path ends with a new project on the host; `onProject` names it.
 * Shared by New Session's Run on and the handover dialog.
 */
export function SiblingSetup({
  hostId,
  sourceFolder,
  originUrl,
  autoScan = true,
  linkedTo = null,
  onProject,
}: {
  hostId: string;
  /** The LOCAL checkout whose origin a clone takes. */
  sourceFolder: string;
  originUrl: string;
  /** Look for a clone at once (default). */
  autoScan?: boolean;
  /**
   * The project of this machine the host project serves: listed under it
   * (lib/projects/linked.ts). Null = a project of its own.
   */
  linkedTo?: string | null;
  onProject: (projectId: string) => void;
}) {
  const host = getHost(hostId);
  const label = host?.label ?? 'the server';
  const status = useHostStatus(hostId);
  const home = status?.facts?.home ?? null;
  const repo = repoNameOf(originUrl);
  const name = repoFolderOf(originUrl) ?? repo.split('/').pop() ?? 'repo';
  const [scan, setScan] = useState<
    | { state: 'idle' }
    | { state: 'scanning' }
    | { state: 'done'; folders: ScannedFolder[] }
    | { state: 'error'; error: string }
  >({ state: 'idle' });
  const [picking, setPicking] = useState<'existing' | 'clone-parent' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);
  const [parent, setParent] = useState('');
  const [progress, setProgress] = useState<CloneProgress | null>(null);
  /** The server's own keys were refused over ssh: offer this computer's. */
  const [keysOffer, setKeysOffer] = useState(false);
  const [forwarding, setForwarding] = useState(false);
  const cloneId = useRef<string | null>(null);

  useEffect(() => {
    if (home && !parent) setParent(`${home.replace(/\/+$/, '')}/src`);
  }, [home, parent]);

  useEffect(
    () =>
      hostCloneBridge()?.onCloneProgress((id, p) => {
        if (id === cloneId.current) setProgress(p);
      }),
    [],
  );

  const look = async (): Promise<void> => {
    setScan({ state: 'scanning' });
    const r = await window.api?.projects?.scanHost(hostId).catch((err: unknown) => ({
      error: String(err),
    }));
    if (!r || 'error' in r) {
      setScan({ state: 'error', error: r?.error ?? `${label} did not answer` });
      return;
    }
    setScan({ state: 'done', folders: r.folders });
  };

  const autoRef = useRef(false);
  useEffect(() => {
    if (!autoScan || autoRef.current) return;
    autoRef.current = true;
    void look();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, [autoScan]);

  const add = async (path: string, knownOrigin?: string | null): Promise<void> => {
    setError(null);
    let origin = knownOrigin;
    if (origin === undefined) {
      const r = await window.api?.projects?.origins(hostId, [path]).catch(() => null);
      origin = r && 'origins' in r ? (r.origins[0]?.origin ?? null) : null;
    }
    if (matchOf(originUrl, origin) !== 'exact') {
      const ok = await confirmDialog({
        title: `Use ${tildePath(path, home)} anyway?`,
        description: origin
          ? `Its origin is ${origin} - not ${repo}.`
          : `It has no origin - it may not be ${repo}.`,
        confirmLabel: 'Use it anyway',
      });
      if (!ok) return;
    }
    const r = addHostProject(hostId, path, { linkedTo });
    if ('error' in r) setError(r.error);
    else onProject(r.projectId);
  };

  // The folder as it is NOW: a clone started after a wait (the agent forward)
  // must take a folder changed meanwhile, not the click-time value.
  const parentRef = useRef(parent);
  parentRef.current = parent;
  // Cleared on unmount: a forward that lands after the dialog closed starts nothing.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const clone = async (): Promise<void> => {
    const into = parentRef.current;
    if (!into.startsWith('/')) {
      setError(`Pick a folder on ${label} for the clone.`);
      return;
    }
    setError(null);
    setKeysOffer(false);
    setCloning(true);
    setProgress(null);
    const id = crypto.randomUUID();
    cloneId.current = id;
    const bridge = hostCloneBridge();
    if (!bridge) {
      // An app without extensions has no hosting-repos handlers.
      setCloning(false);
      cloneId.current = null;
      setError(
        'Cloning onto a host is not available in this build - clone it there in a terminal.',
      );
      return;
    }
    const r = await bridge
      .cloneFromProject({
        id,
        projectPath: sourceFolder,
        hostId,
        parent: into,
        name,
        transport: 'ssh',
      })
      .catch((err: unknown) => ({ error: String(err), path: undefined, code: undefined }));
    setCloning(false);
    cloneId.current = null;
    if (!r.path) {
      if (r.code === 'EREMOTEAUTH') {
        // Windows cannot forward its agent (hosts-section.tsx): no offer there.
        if (isWindows) {
          setError(`${label} has no key that can read ${repo} - add one for your account there.`);
          return;
        }
        if (!getHost(hostId)?.forwardAgent) {
          setKeysOffer(true);
          return;
        }
        setError(
          `Neither ${label}'s keys nor this computer's can read ${repo} - check that your account has access to it.`,
        );
        return;
      }
      setError(r.error ?? 'The clone failed.');
      return;
    }
    const added = addHostProject(hostId, r.path, { linkedTo });
    if ('error' in added) setError(added.error);
    else onProject(added.projectId);
  };

  /**
   * Turns Forward SSH agent on for this host (it reconnects), waits until the
   * forward is live and clones again. Only ever on the user's click.
   */
  const forwardKeysAndClone = async (): Promise<void> => {
    setKeysOffer(false);
    setError(null);
    setForwarding(true);
    updateHost(hostId, { forwardAgent: true });
    // `off` while connected is final only AFTER the reconnect (no agent on
    // this computer): main reports `off` for the old connection too, before
    // it drops, so it counts once the host was seen away from `connected`.
    let reconnected = false;
    const s = await waitForHostStatus(
      hostId,
      (st) => {
        if (st.state !== 'connected') reconnected = true;
        return (
          st.state === 'connected' &&
          (st.agentForward === 'live' ||
            st.agentForward === 'refused' ||
            (reconnected && st.agentForward === 'off'))
        );
      },
      30_000,
    );
    if (!alive.current) return;
    setForwarding(false);
    if (s?.agentForward === 'refused') {
      setError(
        `${label} does not allow agent forwarding (AllowAgentForwarding in its sshd_config).`,
      );
      return;
    }
    if (s?.agentForward !== 'live') {
      setError(
        `Could not use this computer's SSH keys on ${label} - is an ssh agent running here with your key loaded (ssh-add -l)?`,
      );
      return;
    }
    await clone();
  };

  const found =
    scan.state === 'done'
      ? scan.folders
          .map((f) => ({ ...f, match: matchOf(originUrl, f.origin) }))
          .filter((f) => f.match !== null)
      : [];

  // One clone of exactly this repository is already there: use it - there is
  // nothing to decide. Several, or a possible one, wait for the user.
  const exactOnly = found.length === 1 && found[0].match === 'exact' ? found[0] : null;
  const autoAdded = useRef(false);
  useEffect(() => {
    if (!exactOnly || autoAdded.current) return;
    autoAdded.current = true;
    void add(exactOnly.path, exactOnly.origin);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per found clone
  }, [exactOnly]);

  const busy = cloning || forwarding;
  const destination = parent ? `${tildePath(parent, home)}/${name}` : null;

  if (scan.state === 'scanning' || (exactOnly && !error)) {
    return (
      <p
        data-testid="sibling-setup"
        className={cn(TEXT_12, 'flex items-center gap-1.5 text-foreground-muted')}
      >
        <Loader2 className="size-3.5 animate-spin" />
        Looking for {repo} on {label}…
      </p>
    );
  }

  return (
    <div
      data-testid="sibling-setup"
      className={cn(TEXT_12, 'flex flex-col gap-2 rounded-md border border-border px-2.5 py-2')}
    >
      {found.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="text-foreground-muted">
            {found.length === 1 ? 'This may be' : 'One of these may be'} {repo} on {label}:
          </p>
          {found.map((f) => (
            <div key={f.path} data-testid="sibling-found" className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                {tildePath(f.path, home)}
                {f.match === 'possible' && f.origin && (
                  <span className="font-sans text-foreground-subtle"> - origin {f.origin}</span>
                )}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void add(f.path, f.origin)}
              >
                Use it
              </Button>
            </div>
          ))}
          <p className="text-foreground-muted">Or clone a fresh copy:</p>
        </div>
      ) : (
        <p className="text-foreground">
          <span className="font-medium">{repo}</span> isn&apos;t on {label} yet.
        </p>
      )}

      {cloning ? (
        <div className="flex items-center gap-2 text-foreground-muted">
          <Loader2 className="size-3.5 animate-spin" />
          <span className="min-w-0 flex-1 truncate">{cloneProgressText(progress)}</span>
          <button
            type="button"
            className={LINK}
            onClick={() => cloneId.current && void hostCloneBridge()?.cancelClone(cloneId.current)}
          >
            Cancel
          </button>
        </div>
      ) : forwarding ? (
        <p className="flex items-center gap-1.5 text-foreground-muted">
          <Loader2 className="size-3.5 animate-spin" />
          Reconnecting {label} with this computer&apos;s SSH keys…
        </p>
      ) : picking ? null : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Button type="button" size="xs" disabled={!destination} onClick={() => void clone()}>
            <Download className="size-3.5" />
            {destination ? `Clone to ${destination}` : `Clone on ${label}`}
          </Button>
          <button type="button" className={LINK} onClick={() => setPicking('clone-parent')}>
            Change folder
          </button>
          <span aria-hidden className="text-foreground-subtle">
            ·
          </span>
          <button type="button" className={LINK} onClick={() => setPicking('existing')}>
            Use existing
          </button>
        </div>
      )}

      {picking && (
        <div className="flex flex-col gap-1">
          <p className="text-foreground-muted">
            {picking === 'clone-parent'
              ? `Pick the folder on ${label} the clone goes into.`
              : `Pick the folder on ${label} that already holds ${repo}.`}
          </p>
          <RemoteFolderPicker
            hostId={hostId}
            onCancel={() => setPicking(null)}
            onPick={(path) => {
              const kind = picking;
              setPicking(null);
              if (kind === 'clone-parent') setParent(path);
              else void add(path);
            }}
          />
        </div>
      )}

      {keysOffer && (
        <div
          role="alert"
          data-testid="sibling-keys-offer"
          className="flex flex-col gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 leading-relaxed text-foreground"
        >
          <p className="flex gap-2">
            <KeyRound className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span>
              {label} has no key that can read {repo}. Use this computer&apos;s SSH keys there while
              double0 is connected? Programs running as your account on {label} could use them too
              during that time. You can turn this off in Settings › Hosts.
            </span>
          </p>
          <div className="flex gap-1.5 pl-5.5">
            <Button type="button" size="xs" onClick={() => void forwardKeysAndClone()}>
              Use my SSH keys and clone
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setKeysOffer(false)}>
              Not now
            </Button>
          </div>
        </div>
      )}

      {scan.state === 'error' && (
        <p className="text-foreground-subtle">
          Could not look for an existing copy ({scan.error}).{' '}
          <button type="button" className={LINK} onClick={() => void look()}>
            Look again
          </button>
        </p>
      )}

      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
