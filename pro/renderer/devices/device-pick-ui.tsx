import { useEffect, useRef, useState } from 'react';
import { Send, X } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { nodeName } from './device-pick';
import type { DevicePick } from './device-pick-state';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

/** The element under the pointer while picking, outlined over the screen with its name. */
export function DevicePickOverlay({ pick }: { pick: DevicePick }) {
  if (!pick.picking) return null;
  const h = pick.hovered;
  return (
    <div className="pointer-events-none absolute inset-0 cursor-crosshair">
      {h && (
        <div
          className="absolute rounded-[3px] border-2 border-primary bg-primary/15"
          style={{
            left: `${h.frame.x * 100}%`,
            top: `${h.frame.y * 100}%`,
            width: `${h.frame.width * 100}%`,
            height: `${h.frame.height * 100}%`,
          }}
        >
          <span
            className={cn(
              'absolute left-0 max-w-[240px] truncate rounded-sm bg-primary px-1.5 py-0.5 text-primary-foreground',
              h.frame.y > 0.06 ? 'bottom-full mb-1' : 'top-full mt-1',
              TEXT_11,
            )}
          >
            {nodeName(h.node)}
          </span>
        </div>
      )}
    </div>
  );
}

/** A picked element waiting for its comment: Send hands it to the session's agent. */
export function DevicePickCard({ pick }: { pick: DevicePick }) {
  const [comment, setComment] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const draft = pick.draft;
  useEffect(() => {
    if (!draft) return;
    setComment('');
    ref.current?.focus();
  }, [draft]);
  if (!draft) return null;
  const n = draft.pick.node;
  const send = (): void => void pick.send(comment);
  // A narrow pane (a phone beside two others) keeps the comment box wide: the
  // crop shrinks and Send moves under the box instead of squeezing it
  // (the title truncated to "Butt…" and the box to a word a line, 2026-12-01).
  return (
    <div className="@container flex shrink-0 gap-3 border-t border-border bg-surface px-3 py-2.5">
      {draft.image && (
        <img
          src={`data:image/png;base64,${draft.image}`}
          alt=""
          className="max-h-16 max-w-20 shrink-0 self-start rounded-sm border border-border object-contain @[420px]:max-h-24 @[420px]:max-w-32"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {/* The element's name keeps its room; what it sits in goes on a line of
            its own - side by side in a narrow pane both truncated to "Butt…"
            and "in FrameL…" (2026-12-01). */}
        <div className={cn('flex items-center gap-2', TEXT_12)}>
          <span className="max-w-[80%] shrink-0 truncate font-medium text-foreground">
            {nodeName(n)}
          </span>
          {n.id && n.label && (
            <span className="min-w-0 truncate text-foreground-subtle">id={n.id}</span>
          )}
          <button
            type="button"
            aria-label="Discard"
            title="Discard"
            onClick={pick.discard}
            className="ml-auto flex size-5 shrink-0 items-center justify-center rounded-sm text-foreground-muted hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
        {draft.pick.path.length > 0 && (
          <div
            className={cn('-mt-1 truncate text-foreground-subtle', TEXT_12)}
            title={draft.pick.path.join(' › ')}
          >
            in {draft.pick.path[draft.pick.path.length - 1]}
          </div>
        )}
        <div className="flex flex-col gap-2 @[420px]:flex-row @[420px]:items-end">
          <textarea
            ref={ref}
            value={comment}
            readOnly={pick.sending}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
              if (e.key === 'Escape') pick.discard();
            }}
            rows={2}
            placeholder="What should the agent change here?"
            className={cn(
              'min-h-[40px] w-full flex-1 resize-none rounded-md bg-muted px-2 py-1.5 text-foreground outline-none focus:ring-1 focus:ring-ring',
              TEXT_12,
            )}
          />
          <button
            type="button"
            onClick={send}
            disabled={pick.sending}
            className={cn(
              'flex h-8 shrink-0 items-center gap-1.5 self-end rounded-md bg-primary px-3 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60',
              TEXT_12,
            )}
          >
            <Send className="size-3.5" />
            {pick.sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
