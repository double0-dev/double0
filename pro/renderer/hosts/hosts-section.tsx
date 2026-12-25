import { useEffect, useState } from 'react';
import { Plus, Server, Trash2 } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { choiceDialog, confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { AddHostDialog } from './add-host-dialog';
import {
  HOST_STATE_LABEL,
  useHostStatuses,
  type HostStatus,
} from '@renderer/lib/hosts/host-status';
import { removeHost, updateHost, useHosts, type Host } from './hosts-store';
import { cn } from '@renderer/lib/utils';
import { Toggle } from '@renderer/routes/_app/-components/settings/settings-controls';
import { isWindows } from '@renderer/lib/settings/keyboard-shortcuts';
import { stopAllSessionsOn } from '@renderer/routes/_app/-components/settings/settings-form';
import { RemoteSessions } from './remote-sessions-settings';
import { HostForwards } from './host-forwards';
import { HostAgents } from './host-agents';

/**
 * Settings › Hosts: the servers
 * sessions can run on. Each row: its state, Connect / Disconnect, what runs
 * there (the runtime build, managed or installed Node), its two switches,
 * Stop all sessions there, Remove runtime, Remove everything (all of
 * ~/.double0 there), Remove host, and Details - the last ssh stderr for when
 * it will not connect.
 * A connected host lists its agent CLIs' sign-in state with Sign in.
 * A host lists its Forwards - while it is away too, so a
 * forward whose listener waits for it can still be stopped.
 */
/** "Own key ED25519 SHA256:…" for a host added with a private key (host-keys.ts). */
function HostKeyLine({ hostId }: { hostId: string }) {
  const [info, setInfo] = useState<{ fingerprint: string | null; type: string | null } | null>(
    null,
  );
  useEffect(() => {
    let live = true;
    void window.api?.hosts?.keyInfo?.(hostId).then((k) => {
      if (live) setInfo(k ?? null);
    });
    return () => {
      live = false;
    };
  }, [hostId]);
  if (!info) return null;
  return (
    <p
      data-testid="host-key"
      className="truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle"
    >
      Own key {[info.type, info.fingerprint].filter(Boolean).join(' ')}
    </p>
  );
}

export function HostsSettingsSection() {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const [adding, setAdding] = useState(false);

  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex items-center justify-between">
        <p className="text-xs leading-relaxed text-foreground-subtle">
          {hosts.length === 0
            ? 'No servers yet. Add one by its ssh alias or user@host.'
            : `${hosts.length} server${hosts.length === 1 ? '' : 's'}`}
        </p>
        <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
          <Plus className="size-3.5" />
          Add host
        </Button>
      </div>
      {hosts.map((host) => (
        <HostRow key={host.id} host={host} status={statuses[host.id] ?? null} />
      ))}
      <AddHostDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}

/** What Remove everything deletes, for its confirms. */
const EVERYTHING_LIST =
  "~/.double0 (the runtime, Node, chat histories, session records, installed agents and language servers, logs) and double0's temporary files";

const PILL: Record<HostStatus['state'], string> = {
  idle: 'bg-muted text-foreground-muted',
  connecting: 'bg-muted text-foreground-muted',
  installing: 'bg-info/15 text-info',
  connected: 'bg-success/15 text-success',
  unreachable: 'bg-warning/15 text-warning',
  'needs-login': 'bg-warning/15 text-warning',
  error: 'bg-destructive/15 text-destructive',
};

function HostRow({ host, status }: { host: Host; status: HostStatus | null }) {
  const [details, setDetails] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const state = status?.state ?? 'idle';
  const facts = status?.facts ?? null;

  async function remove(): Promise<void> {
    const ok = await confirmDialog({
      title: `Remove ${host.label}?`,
      description:
        'double0 stops connecting to this server. Projects on it stay and show the host as missing until you add it again.',
      confirmLabel: 'Remove host',
      destructive: true,
      icon: Trash2,
    });
    if (!ok) return;
    // The default keeps them running - Cancel / Escape keeps them.
    // A reachable host with no other computer on it also offers to delete
    // what double0 put there (it needs the sessions stopped first).
    const canWipe = state === 'connected' && (status?.peers ?? 0) === 0;
    const choice = await choiceDialog<'stop' | 'wipe'>({
      title: `Stop the sessions on ${host.label} too?`,
      description: canWipe
        ? `Sessions on ${host.label} keep running there unless you stop them now. Kept ones are picked up again if you add the server back. Stop and remove everything also deletes ${EVERYTHING_LIST} there.`
        : `Sessions on ${host.label} keep running there unless you stop them now. Kept ones are picked up again if you add the server back.`,
      choices: [
        ...(canWipe
          ? [{ value: 'wipe' as const, label: 'Stop and remove everything', destructive: true }]
          : []),
        { value: 'stop', label: 'Stop sessions', destructive: true },
      ],
      cancelLabel: 'Keep running',
    });
    // Only a connected host can be reached; otherwise its sessions keep running.
    if (choice && state === 'connected') await window.api?.sessions?.stopAll?.(host.id);
    if (choice === 'wipe') {
      const res = await window.api?.hosts?.removeEverything?.(host.id);
      // A refused wipe keeps the host listed, so it can be retried.
      if (res && 'error' in res) {
        setRuntimeError(res.error);
        return;
      }
    }
    void window.api?.hosts?.remove(host.id);
    removeHost(host.id);
  }

  /** Delete everything double0 put there (refused while sessions run). */
  async function removeEverything(): Promise<void> {
    const ok = await confirmDialog({
      title: `Remove everything double0 put on ${host.label}?`,
      description: `Deletes ${EVERYTHING_LIST} on ${host.label}. Your project folders and worktrees stay. The next connect installs the runtime again.`,
      confirmLabel: 'Remove everything',
      destructive: true,
      icon: Trash2,
    });
    if (!ok) return;
    const res = await window.api?.hosts?.removeEverything?.(host.id);
    setRuntimeError(res && 'error' in res ? res.error : null);
  }

  /** Delete the runtime double0 installed there (refused while sessions run). */
  async function removeRuntime(): Promise<void> {
    const ok = await confirmDialog({
      title: `Remove the runtime from ${host.label}?`,
      description: `Deletes what double0 installed under ~/.double0 on ${host.label} (its runtime and Node). Nothing else there changes; the next connect installs it again.`,
      confirmLabel: 'Remove runtime',
      destructive: true,
      icon: Trash2,
    });
    if (!ok) return;
    const res = await window.api?.hosts?.removeRuntime?.(host.id);
    setRuntimeError(res && 'error' in res ? res.error : null);
  }

  return (
    <section
      data-testid="host-row"
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex items-center gap-2">
        <Server className="size-4 shrink-0 text-foreground-muted" />
        <div className="flex min-w-0 flex-1 flex-col">
          <p className="truncate text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
            {host.label}
          </p>
          <p className="truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
            {host.target}
            {host.port !== null ? ` port ${host.port}` : ''}
          </p>
          <HostKeyLine hostId={host.id} />
        </div>
        <span
          data-testid="host-state"
          title={status?.message ?? undefined}
          className={cn(
            'rounded-full px-2 py-0.5 text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold',
            PILL[state],
          )}
        >
          {HOST_STATE_LABEL[state]}
        </span>
        {/* Connected or on its way: Disconnect. Anything else (idle, failed,
            retrying) offers Connect, which also tries again at once. */}
        {state === 'connected' || state === 'connecting' || state === 'installing' ? (
          <Button
            variant="outline"
            size="sm"
            title="Its sessions keep running there and come back on the next connect"
            onClick={() => void window.api?.hosts?.disconnect?.(host.id)}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void window.api?.hosts?.connect(host.id)}
          >
            Connect
          </Button>
        )}
      </div>
      {status?.message && state !== 'connected' && (
        <p className="text-xs leading-relaxed text-foreground-subtle">{status.message}</p>
      )}
      {facts?.build && (
        <p className="text-xs leading-relaxed text-foreground-subtle">
          Runtime {facts.build} · Node {facts.nodeSource === 'installed' ? 'installed' : 'managed'}{' '}
          {facts.node ?? ''}
          {facts.platform ? ` · ${facts.platform}` : ''}
        </p>
      )}
      {state === 'connected' && (status?.peers ?? 0) > 0 && (
        <p data-testid="host-peers" className="text-xs leading-relaxed text-foreground-subtle">
          {status!.peers === 1
            ? `Another computer is connected to ${host.label} - both see the same sessions. The one you type in sets a terminal's size.`
            : `${status!.peers} other computers are connected to ${host.label} - all see the same sessions. The one you type in sets a terminal's size.`}
        </p>
      )}
      {state === 'connected' && <RemoteSessions hostId={host.id} label={host.label} />}
      {state === 'connected' && <HostAgents hostId={host.id} label={host.label} />}
      {/* Listed while the host is away too: a forward's listener stays (same
          local port when it is back), so it must stay stoppable. */}
      <HostForwards hostId={host.id} label={host.label} connected={state === 'connected'} />
      {facts?.platform?.startsWith('darwin') && (
        <p className="text-xs leading-relaxed text-foreground-subtle">
          A Mac that sleeps is unreachable until it wakes - keep {host.label} awake in its energy
          settings.
        </p>
      )}
      <Row
        title="Use the server's own Node"
        description={
          facts?.installedNodeProblem ??
          'Run the runtime on the Node installed there instead of the one double0 downloads. Applies on the next connect.'
        }
      >
        <Toggle
          checked={host.useInstalledNode}
          onChange={(useInstalledNode) => updateHost(host.id, { useInstalledNode })}
          label="Use the server's own Node"
        />
      </Row>
      <Row
        title="Forward SSH agent"
        description={
          isWindows
            ? 'Not available on Windows yet: its ssh keeps keys in a named pipe, which ssh cannot forward to a server here.'
            : "Lets git on the server use this computer's ssh keys, for pushing with your own credentials. While connected, any program of your account on the server could use them too. Turning it on or off reconnects; off removes the forward from the server at once."
        }
      >
        <Toggle
          checked={host.forwardAgent && !isWindows}
          disabled={isWindows}
          onChange={(forwardAgent) => updateHost(host.id, { forwardAgent })}
          label="Forward SSH agent"
        />
      </Row>
      {/* Wraps: the four actions are wider than the settings pane (they
          pushed it sideways and clipped its left edge, e2e 2026-10-31). */}
      <div data-testid="host-actions" className="flex flex-wrap items-start gap-2">
        {/* Only with something to show - the last ssh error output. */}
        {status?.details && (
          <Button variant="ghost" size="sm" onClick={() => setDetails((d) => !d)}>
            {details ? 'Hide details' : 'Details'}
          </Button>
        )}
        <div className="flex min-w-0 flex-1 flex-wrap justify-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={state !== 'connected'}
            title={state === 'connected' ? undefined : `Connect to ${host.label} first`}
            onClick={() => void stopAllSessionsOn(host)}
          >
            Stop all sessions
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={state !== 'connected' || (status?.peers ?? 0) > 0}
            title={
              state !== 'connected'
                ? `Connect to ${host.label} first`
                : (status?.peers ?? 0) > 0
                  ? `Another computer is connected to ${host.label}`
                  : undefined
            }
            onClick={() => void removeRuntime()}
          >
            Remove runtime
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={state !== 'connected' || (status?.peers ?? 0) > 0}
            title={
              state !== 'connected'
                ? `Connect to ${host.label} first`
                : (status?.peers ?? 0) > 0
                  ? `Another computer is connected to ${host.label}`
                  : undefined
            }
            onClick={() => void removeEverything()}
          >
            Remove everything
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            onClick={() => void remove()}
          >
            Remove host
          </Button>
        </div>
      </div>
      {runtimeError && (
        <p role="alert" className="text-xs leading-relaxed text-destructive">
          {runtimeError}
        </p>
      )}
      {details && status?.details && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
          {status.details}
        </pre>
      )}
    </section>
  );
}

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
          {title}
        </p>
        <p className="text-xs leading-relaxed text-foreground-subtle">{description}</p>
      </div>
      {children}
    </div>
  );
}
