import { Server } from 'lucide-react';
import { features } from './features';
import { useHostStatus } from '@renderer/lib/hosts/host-status';
import { useHosts } from './hosts-store';
import { cn } from '@renderer/lib/utils';

/**
 * The host a remote project / session runs on:
 * a short label chip. Muted with a tooltip when this machine has no such
 * host (an imported database - the row is kept, never rewritten), warning
 * tinted while the host is unreachable. Nothing for a local project.
 */
export function HostBadge({
  hostId,
  className,
}: {
  hostId: string | null | undefined;
  className?: string;
}) {
  const hosts = useHosts();
  const status = useHostStatus(hostId);
  if (!features.remoteSessions || !hostId) return null;
  const host = hosts.find((h) => h.id === hostId);
  const missing = !host;
  const down = status?.state === 'unreachable' || status?.state === 'needs-login';
  const title = missing
    ? 'This server is not set up on this machine - add it in Settings › Hosts'
    : down
      ? `${host.label} is unreachable`
      : `Runs on ${host.label}`;
  return (
    <span
      data-testid="host-badge"
      title={title}
      className={cn(
        'inline-flex h-4 max-w-[120px] shrink-0 items-center gap-1 rounded-sm border px-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-medium',
        missing
          ? 'border-dashed border-border text-foreground-subtle'
          : down
            ? 'border-warning/40 bg-warning/[0.08] text-warning'
            : 'border-border bg-muted text-foreground-muted',
        className,
      )}
    >
      <Server className="size-2.5 shrink-0" />
      <span className="truncate">{missing ? 'missing host' : host.label}</span>
    </span>
  );
}
