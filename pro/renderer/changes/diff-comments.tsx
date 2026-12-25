import { useContext, type CSSProperties } from 'react';
import { Loader2, MessageSquarePlus, Plus, SendHorizontal, Trash2, X } from 'lucide-react';
import { DIFF_PINNED } from './diff-layout';
import { anchorLabel, describeAnchorLines, type ReviewAnchor } from './anchor';
import type { ReviewComment } from './review-prompt';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { clearReview, reviewTarget, sendReview, useSessionReview } from './review-store';
import { cn } from '@renderer/lib/utils';
import { WorkspaceLayoutContext } from '@renderer/lib/workspace/layout-context';
import { isMac } from '@renderer/lib/settings/keyboard-shortcuts';

// Comments on diff lines, sent to the session's agent.
// Shared by the session changes drawer
// and the Changes tool's inline and split diffs.

/** The composer's state: the lines it is about (a copy, so a diff refresh keeps
 * it) and what has been typed. */
export type Draft = { anchor: ReviewAnchor; text: string; sending: boolean; error: string | null };

/** The send keys as this platform writes them (copy is OS-neutral). */
const SEND_KEY = isMac ? '⌘↩' : 'Ctrl+↩';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

/** The gutter "+" over a line number: shown while the row (a `group/line`) is
 * hovered or the button has keyboard focus. */
export function GutterAddButton({
  onPick,
  className,
}: {
  onPick: (extend: boolean) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label="Comment on this line"
      title="Comment on this line (⇧-click to extend the selection)"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => onPick(e.shiftKey)}
      className={cn(
        // Faded out, not display:none - so Tab still reaches it (keyboard path).
        'absolute top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 outline-none group-hover/line:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-primary',
        className,
      )}
    >
      <Plus className="size-[11px]" strokeWidth={2.5} />
    </button>
  );
}

export function CommentComposer({
  draft,
  fileName,
  inset,
  font,
  onChange,
  onClose,
  onAdd,
  onSend,
  onSendAll,
}: {
  draft: Draft;
  fileName: string;
  inset: string;
  font: CSSProperties;
  onChange: (text: string) => void;
  onClose: () => void;
  onAdd: () => void;
  onSend: () => void;
  onSendAll: () => void;
}) {
  const empty = !draft.text.trim();
  return (
    <div className={cn('py-1.5', inset, DIFF_PINNED)} style={font}>
      <div className="overflow-hidden rounded-md border border-primary bg-surface-elevated">
        <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5">
          <MessageSquarePlus className="size-3 shrink-0 text-primary" />
          <span className={cn('shrink-0 font-semibold text-foreground', TEXT_11)}>
            Comment on {describeAnchorLines(draft.anchor, '–')}
          </span>
          <div className="min-w-0 flex-1" />
          <span className={cn('min-w-0 truncate font-mono text-foreground-subtle', TEXT_10)}>
            {fileName}
          </span>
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
          value={draft.text}
          // Locked while it is on its way: what was sent is what was typed.
          readOnly={draft.sending}
          placeholder="What should the agent change here?"
          aria-label="Comment"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // The drawer walks its rows on ↑/↓ and closes on Esc; none of that
            // may happen while typing here.
            e.stopPropagation();
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              if (e.shiftKey) onSendAll();
              else onSend();
            }
          }}
          className={cn(
            'block w-full resize-none bg-transparent px-2.5 py-2 leading-snug text-foreground outline-none placeholder:text-foreground-subtle',
            TEXT_12,
          )}
        />
        <div className="flex items-center gap-1.5 px-2 pb-2 pl-2.5">
          {draft.error ? (
            <span className={cn('min-w-0 flex-1 text-destructive', TEXT_10)}>{draft.error}</span>
          ) : (
            <div className="min-w-0 flex-1" />
          )}
          <button
            type="button"
            disabled={empty || draft.sending}
            onClick={onAdd}
            className={cn(
              'shrink-0 rounded-sm border border-border-strong px-2 py-[3px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40',
              TEXT_11,
            )}
          >
            Add to review
          </button>
          <button
            type="button"
            disabled={empty || draft.sending}
            onClick={onSend}
            title={`Send just this comment now (${SEND_KEY})`}
            className={cn(
              'flex shrink-0 items-center gap-1 rounded-sm bg-primary px-2 py-[3px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40',
              TEXT_11,
            )}
          >
            {draft.sending ? (
              <Loader2 className="size-[11px] animate-spin" />
            ) : (
              <SendHorizontal className="size-[11px]" />
            )}
            Send now
          </button>
        </div>
      </div>
    </div>
  );
}

export function CommentCard({
  comment,
  outdated = false,
  inset,
  font,
  onDelete,
}: {
  comment: ReviewComment;
  outdated?: boolean;
  inset: string;
  font: CSSProperties;
  onDelete: () => void;
}) {
  return (
    <div className={cn('py-1', inset, DIFF_PINNED)} style={font}>
      <div className="flex flex-col gap-0.5 rounded-md border border-border bg-surface px-2.5 py-1.5">
        <div className="flex items-center gap-1.5">
          <span className={cn('font-semibold text-foreground-muted', TEXT_10)}>
            {anchorLabel(comment.anchor)}
          </span>
          <span
            className={cn(
              'rounded-full px-1.5 py-px font-medium',
              outdated ? 'bg-warning/15 text-warning' : 'bg-muted text-foreground-muted',
              'text-[length:calc(9px*var(--ui-font-scale,1))]',
            )}
          >
            {outdated ? 'Outdated' : 'In review'}
          </span>
          <div className="min-w-0 flex-1" />
          <button
            type="button"
            aria-label="Delete comment"
            title="Delete comment"
            onClick={onDelete}
            className="flex size-4 shrink-0 items-center justify-center rounded-sm text-foreground-subtle hover:bg-muted hover:text-foreground"
          >
            <Trash2 className="size-[11px]" />
          </button>
        </div>
        {outdated && (
          <pre
            className={cn(
              'max-h-24 overflow-hidden whitespace-pre font-mono text-foreground-subtle line-through decoration-foreground-subtle/50',
              TEXT_10,
            )}
          >
            {comment.anchor.lines.map((l) => l.text).join('\n')}
          </pre>
        )}
        <p className={cn('whitespace-pre-wrap break-words leading-snug text-foreground', TEXT_12)}>
          {comment.body}
        </p>
      </div>
    </div>
  );
}

/** The "1 comment" badge on a hunk header whose lines are folded away. */
export function HunkCommentBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span
      className={cn(
        'flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-1.5 py-px font-medium text-primary',
        TEXT_10,
      )}
    >
      {count} comment{count === 1 ? '' : 's'}
    </span>
  );
}

/**
 * The session's review under a diff: how many comments wait, where they go,
 * Clear and Send. Hidden while the review is empty and nothing failed.
 */
export function ReviewBar() {
  const scope = useReviewScope();
  const review = useSessionReview(scope?.sessionId ?? null);
  // Subscribed for the target line: opening or closing the agent tab changes
  // it (the send itself reads the layout at click time).
  useContext(WorkspaceLayoutContext);
  if (!scope || (review.comments.length === 0 && !review.error)) return null;
  const sessionId = scope.sessionId;
  const target = reviewTarget(sessionId, scope.getLayout());
  const count = review.comments.length;
  const files = new Set(review.comments.map((c) => c.anchor.path)).size;
  const blocked = !target;
  const detail = review.error
    ? review.error
    : blocked
      ? 'No agent in this session.'
      : `across ${files} file${files === 1 ? '' : 's'} · to ${target.label}`;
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
          {count === 0 ? 'Review not sent' : `${count} comment${count === 1 ? '' : 's'} in review`}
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
        onClick={() => clearReview(sessionId)}
        className={cn('shrink-0 px-1 text-foreground-muted hover:text-foreground', TEXT_11)}
      >
        Clear
      </button>
      <button
        type="button"
        disabled={blocked || count === 0 || review.sending}
        onClick={() => void sendReview(sessionId, scope.getLayout())}
        title="Send every comment to the agent as one message"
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
