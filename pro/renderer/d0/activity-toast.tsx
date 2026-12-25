import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Bot, X } from 'lucide-react';
import {
  activityLine,
  currentToasts,
  dismissToast,
  subscribeToasts,
  undoActivity,
  type D0Toast,
} from './d0-activity';

// "Claude Code added the command Dev server - Undo",
// in the window that shows
// the session. Mounted as a status bar item, which every mounted session view
// renders: one of them - the first mounted - draws the toasts for the window.

let nextHost = 0;
const hosts: number[] = [];
const hostListeners = new Set<() => void>();
const emitHosts = (): void => {
  for (const l of hostListeners) l();
};

/** Whether this mount is the one that draws (the oldest still mounted). */
function useIsToastHost(): boolean {
  const [id] = useState(() => ++nextHost);
  useEffect(() => {
    hosts.push(id);
    emitHosts();
    return () => {
      hosts.splice(hosts.indexOf(id), 1);
      emitHosts();
    };
  }, [id]);
  return useSyncExternalStore(
    (l) => {
      hostListeners.add(l);
      return () => hostListeners.delete(l);
    },
    () => hosts[0] === id,
  );
}

function ToastRow({ toast }: { toast: D0Toast }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { entry } = toast;
  return (
    <div
      role="status"
      className="pointer-events-auto flex max-w-[420px] items-start gap-2 rounded-md border border-border bg-surface px-3 py-2 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground shadow-lg"
    >
      <Bot className="mt-0.5 size-3.5 shrink-0 text-foreground-muted" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* Text an agent supplied stays text: no links, no markup. */}
        <span className="break-words">{activityLine(entry, toast.agent)}</span>
        {error && <span className="text-destructive">{error}</span>}
      </div>
      {entry.undo && !error && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void undoActivity(entry.id).then((err) => {
              setBusy(false);
              if (err) setError(err);
              else dismissToast(entry.id);
            });
          }}
          className="shrink-0 rounded px-1.5 font-semibold text-primary hover:bg-primary/15 disabled:opacity-50"
        >
          Undo
        </button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissToast(entry.id)}
        className="shrink-0 rounded p-0.5 text-foreground-subtle hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** The toasts of what agents just did through `d0` (a status bar item that draws nothing inline). */
export function D0ActivityToasts() {
  const isHost = useIsToastHost();
  const toasts = useSyncExternalStore(subscribeToasts, currentToasts);
  if (!isHost || toasts.length === 0) return null;
  return createPortal(
    <div className="pointer-events-none fixed right-4 bottom-10 z-50 flex flex-col items-end gap-2">
      {toasts.map((t) => (
        <ToastRow key={t.entry.id} toast={t} />
      ))}
    </div>,
    document.body,
  );
}
