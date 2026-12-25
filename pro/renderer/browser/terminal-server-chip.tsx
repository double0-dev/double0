import { AppWindow, X } from 'lucide-react';
import { addressParts } from '@renderer/lib/url';
import { dismissServer, useServerDismissed, useServerForward, useTerminalServers } from './servers';
import { useHosts } from '../hosts/hosts-store';
import { cn } from '@renderer/lib/utils';

// The chip a terminal shows when its program announced a dev server:
// top-right of
// the pane like the find bar, `● localhost:5173 · Dev server ready · Open
// preview · ×`. Dismissed per terminal and server until the server goes away.
// A terminal on a remote host:
// the chip names the host and port (`build-box:5173`); Open preview forwards
// it (the opener goes through `resolveServerUrl`) and the tooltip says the
// preview goes through a local port - the page's own `localhost:5173` links
// point at THIS machine.

const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

export function TerminalServerChip({
  ptyId,
  onOpen,
}: {
  ptyId: string;
  onOpen: (url: string) => void;
}) {
  const urls = useTerminalServers(ptyId);
  // The newest server is the one just started.
  const url = urls[urls.length - 1];
  const dismissed = useServerDismissed(ptyId, url);
  const forward = useServerForward(url);
  const hostLabel = useHosts().find((h) => h.id === forward?.hostId)?.label ?? 'the server';
  if (!url || dismissed) return null;
  const label = forward ? `${hostLabel}:${forward.port}` : addressParts(url).origin;
  return (
    <div
      role="status"
      title={
        forward
          ? forward.open
            ? `${forward.remote} on ${hostLabel}, forwarded to ${addressParts(url).origin} - the server's localhost is ${hostLabel}`
            : `${forward.remote} on ${hostLabel} - opening it forwards it to this machine; the server's localhost is ${hostLabel}`
          : undefined
      }
      // The pane wrapper refocuses the terminal on pointer-up; keep clicks here.
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      className="absolute top-2 right-3 z-20 flex h-8 max-w-[calc(100%-24px)] items-center gap-2 rounded-md border border-border bg-surface-elevated pr-1 pl-2.5 shadow-sm"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-success" />
      <span className={cn('min-w-0 truncate font-mono text-foreground', TEXT_12)}>{label}</span>
      <span className={cn('min-w-0 truncate whitespace-nowrap text-foreground-muted', TEXT_12)}>
        Dev server ready
      </span>
      <button
        type="button"
        onClick={() => {
          onOpen(url);
          // Opened - the chip has done its job until the server restarts.
          dismissServer(ptyId, url);
        }}
        className={cn(
          'flex shrink-0 items-center gap-1.5 rounded-sm bg-primary px-2.5 py-1 font-medium text-primary-foreground transition-opacity hover:opacity-90',
          TEXT_12,
        )}
      >
        <AppWindow className="size-[13px]" />
        Open preview
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => dismissServer(ptyId, url)}
        className="flex size-[22px] shrink-0 items-center justify-center rounded-sm text-foreground-muted hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
