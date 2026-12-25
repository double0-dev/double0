import { Loader2 } from 'lucide-react';
import type { FileIndex } from '@renderer/lib/search/types';
import { canConnectHosts, connectHost, useHostStatuses } from '@renderer/lib/hosts/host-status';

/**
 * Where each remote host's files stand: a walk running
 * there, or a host that is away. Away is said as it is - a host nobody
 * connected this launch is "not connected", not "unreachable" - and whether
 * its last list is in the results (it lives in main's memory, so none after a
 * restart). Search never wakes a host by itself; Connect is the user's ask.
 */
export function HostIndexNotes({
  index,
  label,
}: {
  index: FileIndex;
  label: (id: string) => string;
}) {
  const statuses = useHostStatuses();
  if (index.pending.length === 0 && index.unreachable.length === 0) return null;
  const connectable = canConnectHosts();
  return (
    <div
      data-testid="search-host-index"
      className="flex flex-col gap-1 px-3 py-2 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-subtle"
    >
      {index.pending.map((id) => (
        <div key={`p:${id}`} className="flex items-center gap-2">
          <Loader2 aria-hidden className="size-3 animate-spin" />
          Indexing {label(id)}…
        </div>
      ))}
      {index.unreachable.map((id) => {
        const state = statuses[id]?.state;
        const connecting = state === 'connecting' || state === 'installing';
        const away = state === 'unreachable' ? 'is unreachable' : 'is not connected';
        const hasList = index.files.some((f) => f.hostId === id && f.stale);
        return (
          <div key={`u:${id}`} className="flex items-center gap-2">
            {connecting ? (
              <>
                <Loader2 aria-hidden className="size-3 animate-spin" />
                Connecting to {label(id)}…
              </>
            ) : (
              <>
                <span>
                  {label(id)} {away} -{' '}
                  {hasList ? 'showing the last list' : 'its files are not listed'}
                </span>
                {connectable && (
                  <button
                    type="button"
                    className="text-primary hover:underline"
                    onClick={() => connectHost(id)}
                  >
                    Connect
                  </button>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
