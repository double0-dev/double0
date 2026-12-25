import { sourceLabel } from './source-link';
import type { CSSProperties } from 'react';
import { Loader2, SendHorizontal, SquareDashedMousePointer, X } from 'lucide-react';
import { clearBrowserReview, sendBrowserReview, useBrowserReview } from './browser-review';
import { reviewTarget } from '../changes/review-store';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { elementLabel } from './element-prompt';
import { cn } from '@renderer/lib/utils';
import type { BrowserElement } from '../../main/browser/element';
import { isMac } from '@renderer/lib/settings/keyboard-shortcuts';

// The comment box under a picked element and the review bar at the bottom of
// a browser tab - the same
// vocabulary as the diff comments (changes/diff-comments.tsx), for elements.

/** The send keys as this platform writes them (copy is OS-neutral). */
const SEND_KEY = isMac ? '⌘↩' : 'Ctrl+↩';
const SEND_ALL_KEY = isMac ? '⇧⌘↩' : 'Ctrl+Shift+↩';

const TEXT_10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';
const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

export function ElementComposer({
  element,
  style,
  sending,
  error,
  onAdd,
  onSend,
  onSendAll,
  onClose,
  onOpenSource,
  text,
  onText,
}: {
  element: BrowserElement;
  /** The comment, held by the page so a reload or a hidden tab keeps it. */
  text: string;
  onText: (text: string) => void;
  style: CSSProperties;
  /** Open the element's source file (set only when it lies in the session's folder). */
  onOpenSource?: () => void;
  sending: boolean;
  error: string | null;
  onAdd: (comment: string) => void;
  onSend: (comment: string) => void;
  onSendAll: (comment: string) => void;
  onClose: () => void;
}) {
  const empty = !text.trim();
  return (
    <div
      className="pointer-events-auto absolute z-20 overflow-hidden rounded-md border border-primary bg-surface-elevated shadow-lg"
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5">
        <SquareDashedMousePointer className="size-3 shrink-0 text-primary" />
        <span className={cn('shrink-0 font-semibold text-foreground', TEXT_11)}>
          Comment on {elementLabel(element)}
        </span>
        <div className="min-w-0 flex-1" />
        {element.source && onOpenSource ? (
          <button
            type="button"
            title={`Open ${element.source.file}:${element.source.line}`}
            onClick={onOpenSource}
            className={cn(
              'min-w-0 truncate font-mono text-primary underline-offset-2 hover:underline',
              TEXT_10,
            )}
          >
            {sourceLabel(element.source.file, element.source.line)}
          </button>
        ) : (
          <span
            title={element.source ? `${element.source.file}:${element.source.line}` : undefined}
            className={cn('min-w-0 truncate font-mono text-foreground-subtle', TEXT_10)}
          >
            {element.source
              ? sourceLabel(element.source.file, element.source.line)
              : (element.components[0] ?? element.selector)}
          </span>
        )}
        <button
          type="button"
          aria-label="Discard comment"
          title="Discard (Esc)"
          onClick={onClose}
          className="flex size-4 shrink-0 items-center justify-center rounded-sm text-foreground-subtle hover:bg-muted hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      </div>
      <textarea
        autoFocus
        rows={3}
        value={text}
        readOnly={sending}
        placeholder="What should the agent change here?"
        aria-label="Comment"
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (e.shiftKey) onSendAll(text);
            else if (!empty) onSend(text);
          }
        }}
        className={cn(
          'block w-full resize-none bg-transparent px-2.5 py-2 leading-snug text-foreground outline-none placeholder:text-foreground-subtle',
          TEXT_12,
        )}
      />
      <div className="flex items-center gap-1.5 px-2 pb-2 pl-2.5">
        {error ? (
          <span className={cn('min-w-0 flex-1 text-destructive', TEXT_10)}>{error}</span>
        ) : (
          <div className="min-w-0 flex-1" />
        )}
        <button
          type="button"
          disabled={sending}
          onClick={() => onAdd(text)}
          className={cn(
            'shrink-0 rounded-sm border border-border-strong px-2 py-[3px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40',
            TEXT_11,
          )}
        >
          Add to review
        </button>
        <button
          type="button"
          disabled={empty || sending}
          onClick={() => onSend(text)}
          title={`Send just this element now (${SEND_KEY})`}
          className={cn(
            'flex shrink-0 items-center gap-1 rounded-sm bg-primary px-2 py-[3px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40',
            TEXT_11,
          )}
        >
          {sending ? (
            <Loader2 className="size-[11px] animate-spin" />
          ) : (
            <SendHorizontal className="size-[11px]" />
          )}
          Send now
        </button>
      </div>
    </div>
  );
}

export function BrowserReviewBar({
  sessionId,
  getLayout,
  agentFolder,
  device,
  pageUrl,
}: {
  sessionId: string;
  getLayout: () => WorkspaceLayout;
  agentFolder: string | null;
  device: string | null;
  pageUrl: string;
}) {
  const review = useBrowserReview(sessionId);
  if (review.items.length === 0 && !review.error) return null;
  const count = review.items.length;
  const target = reviewTarget(sessionId, getLayout());
  const blocked = !target;
  let path: string;
  try {
    path = new URL(pageUrl).pathname;
  } catch {
    path = '';
  }
  const detail = review.error
    ? review.error
    : blocked
      ? 'No agent in this session.'
      : `${path ? `on ${path} · ` : ''}to ${target.label}`;
  const allElements = review.items.every((i) => i.kind === 'element');
  const noun = allElements
    ? count === 1
      ? 'element'
      : 'elements'
    : count === 1
      ? 'item'
      : 'items';
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-border bg-surface-elevated px-2.5 py-2">
      <span
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-full bg-primary font-bold text-primary-foreground',
          TEXT_10,
        )}
      >
        {count}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className={cn('truncate font-semibold text-foreground', TEXT_11)}>
          {count === 0 ? 'Review not sent' : `${count} ${noun} in review`}
        </span>
        <span
          title={detail}
          className={cn(
            'truncate',
            review.error || blocked ? 'text-warning' : 'text-foreground-subtle',
            TEXT_10,
          )}
        >
          {detail}
        </span>
      </div>
      <button
        type="button"
        onClick={() => clearBrowserReview(sessionId)}
        className={cn('shrink-0 px-1 text-foreground-muted hover:text-foreground', TEXT_11)}
      >
        Clear
      </button>
      <button
        type="button"
        disabled={blocked || count === 0 || review.sending}
        onClick={() => void sendBrowserReview(sessionId, getLayout(), agentFolder, { device })}
        title={`Send the whole review to the agent as one message (${SEND_ALL_KEY} from a comment)`}
        className={cn(
          'flex shrink-0 items-center gap-1.5 rounded-sm bg-primary px-2.5 py-1 font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40',
          TEXT_11,
        )}
      >
        {review.sending ? (
          <Loader2 className="size-[11px] animate-spin" />
        ) : (
          <SendHorizontal className="size-[11px]" />
        )}
        {review.sending ? 'Sending…' : 'Send'}
      </button>
    </div>
  );
}
