import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, MessageSquare } from 'lucide-react';
import { TextPart } from '@tanstack/ai-react/ui';
import { markdownHighlighter } from '@renderer/lib/markdown/highlight';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { cn } from '@renderer/lib/utils';
import { commentMarkdown } from './comment-markdown';
import { parseUnifiedDiff, type DiffLine } from '@renderer/lib/git/diff';
import { onMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';
import { diffLanguageForPath, highlightHunk, type HlToken } from './diff-highlight';
import { useChangesFontStyle } from './font';
import { DrawerLine } from './session-changes-drawer';
import { useGit } from './git-context';
import { providerWords, type MergeRequest, type MergeRequestsContext } from './merge-requests-view';
import { agentRelativePath, formatThreadsPrompt } from './review-prompt';
import { reviewTarget, sendTextToAgent, useSessionReview } from './review-store';
import type { RequestThread } from '../../main/merge-requests/threads';

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const LABEL =
  'font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle';
const BOX =
  'w-full resize-y rounded-md border border-border bg-input px-2 py-1.5 text-foreground outline-none placeholder:text-foreground-muted focus:border-border-strong';

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | { state: 'ready'; threads: RequestThread[] };
type Write =
  | { kind: 'reply'; threadId: string; body: string }
  | { kind: 'comment'; body: string }
  | { kind: 'resolve'; threadId: string; resolved: boolean };

/**
 * The request panel's conversation:
 * review threads on the diff - reply, resolve, unresolve - and the request's
 * general comments with a box to add one. "Send unresolved to the agent"
 * hands the open threads to the session's agent as one prompt, only when
 * the request's branch is the one checked out here (otherwise the agent
 * would change another checkout).
 */
export function RequestThreads({
  mr,
  context,
}: {
  mr: MergeRequest;
  context: MergeRequestsContext | null;
}) {
  const git = useGit();
  const root = git.cwd;
  const scope = useReviewScope();
  const review = useSessionReview(scope?.sessionId ?? null);
  const words = providerWords(context?.provider ?? null);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [tick, setTick] = useState(0);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  // Every fresh read of the request (the list's poll, focus, a push) re-reads
  // its threads too: a review that lands while the panel is open showed only
  // after the panel was closed and opened again. Each read is a new `mr`.
  useEffect(() => {
    if (!root) return;
    let alive = true;
    void window.api.mergeRequests.threads(root, mr.number).then((r) => {
      if (!alive) return;
      setLoad(
        'error' in r ? { state: 'error', error: r.error } : { state: 'ready', threads: r.threads },
      );
    });
    return () => {
      alive = false;
    };
  }, [root, mr, tick]);

  useEffect(() => {
    setLoad({ state: 'loading' });
    setReplyTo(null);
    setDraft('');
    setComment('');
    setError(null);
    setNotice(null);
  }, [mr.number]);

  async function write(w: Write, after?: () => void): Promise<void> {
    if (!root) return;
    setBusy(true);
    setError(null);
    try {
      const r = await window.api.mergeRequests.writeThread(root, { ...w, number: mr.number });
      if ('error' in r) return setError(r.error);
      after?.();
      reload();
    } finally {
      setBusy(false);
    }
  }

  if (!root) return null;
  const threads = load.state === 'ready' ? load.threads : [];
  const reviews = threads.filter((t) => t.kind === 'review');
  const open = reviews.filter((t) => !t.resolved);
  const resolved = reviews.filter((t) => t.resolved);
  const general = threads.filter((t) => t.kind === 'general');

  // The agent works in the session's checkout: only the request's own branch.
  const current = git.status?.repo && !git.status.detached ? git.status.branch : null;
  const layout = scope?.getLayout() ?? null;
  const target = scope ? reviewTarget(scope.sessionId, layout) : null;
  const canSend = !!scope && !!target && current === mr.sourceBranch && open.length > 0;

  async function sendToAgent(): Promise<void> {
    if (!scope || !canSend) return;
    setError(null);
    const text = formatThreadsPrompt(`${words.noun} ${words.sigil}${mr.number}`, open, (p) =>
      agentRelativePath(p, root, scope.agentCwd),
    );
    const r = await sendTextToAgent(scope.sessionId, scope.getLayout(), text);
    if ('error' in r) setError(r.error);
    else
      setNotice(
        `Sent ${open.length} thread${open.length === 1 ? '' : 's'} to ${target?.label ?? 'the agent'}.`,
      );
  }

  const card = (t: RequestThread) => (
    <div
      key={t.id}
      className="flex min-w-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border px-2.5 py-2"
    >
      {t.path && (
        <div className={cn('flex items-center gap-1.5', SMALL)}>
          <span className="min-w-0 flex-1 truncate font-mono text-foreground" title={t.path}>
            {t.path}
            {t.line != null && `:${t.line}`}
          </span>
          {t.outdated && (
            <span className="shrink-0 rounded-sm bg-muted px-1 text-foreground-muted">
              outdated
            </span>
          )}
          {t.resolved && <CheckCircle2 className="size-3 shrink-0 text-success" />}
        </div>
      )}
      {t.hunk && <ThreadHunk path={t.path} hunk={t.hunk} />}
      {t.comments.map((c) => (
        <div key={c.id} className={cn('flex min-w-0 flex-col gap-0.5', SMALL)}>
          <span className="truncate font-semibold text-foreground" title={c.author}>
            {c.author}
          </span>
          <TextPart
            content={commentMarkdown(c.body)}
            role="user"
            highlighter={markdownHighlighter}
            className="rendered-markdown min-w-0 leading-snug text-foreground [overflow-wrap:anywhere]"
          />
        </div>
      ))}
      {t.kind === 'review' && (
        <>
          {replyTo === t.id ? (
            <div className="flex flex-col gap-1.5">
              <textarea
                aria-label="Reply"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
                autoFocus
                placeholder="Reply…"
                className={cn(BOX, SMALL)}
              />
              <div className={cn('flex justify-end gap-3', SMALL)}>
                <button
                  type="button"
                  onClick={() => setReplyTo(null)}
                  className="text-foreground-muted hover:text-foreground"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy || !draft.trim()}
                  onClick={() =>
                    void write({ kind: 'reply', threadId: t.id, body: draft }, () => {
                      setReplyTo(null);
                      setDraft('');
                    })
                  }
                  className="font-semibold text-primary hover:underline disabled:opacity-50"
                >
                  Send reply
                </button>
              </div>
            </div>
          ) : (
            <div className={cn('flex gap-3', SMALL)}>
              <button
                type="button"
                onClick={() => {
                  setReplyTo(t.id);
                  setDraft('');
                }}
                className="text-foreground-muted hover:text-foreground"
              >
                Reply
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void write({ kind: 'resolve', threadId: t.id, resolved: !t.resolved })
                }
                className="text-foreground-muted hover:text-foreground disabled:opacity-50"
              >
                {t.resolved ? 'Unresolve' : 'Resolve'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-border px-3 py-3">
      {/* A narrow panel moves the button under the label; neither wraps inside. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={LABEL}>CONVERSATION</span>
        {open.length > 0 && (
          <span className="shrink-0 whitespace-nowrap rounded-full bg-warning/15 px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-warning">
            {open.length} open
          </span>
        )}
        <span className="min-w-0 flex-1" />
        {canSend && (
          <button
            type="button"
            disabled={review.sending}
            onClick={() => void sendToAgent()}
            title={`Send the open threads to ${target?.label} as one prompt`}
            className={cn(
              'flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border px-1.5 py-[2px] font-medium text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground disabled:opacity-50',
              SMALL,
            )}
          >
            {review.sending && <Loader2 className="size-3 animate-spin" />}
            Send open threads to agent
          </button>
        )}
      </div>
      {load.state === 'loading' && (
        <p className={cn('text-foreground-muted', SMALL)}>Loading the conversation…</p>
      )}
      {load.state === 'error' && <p className={cn('text-foreground-muted', SMALL)}>{load.error}</p>}
      {load.state === 'ready' && threads.length === 0 && (
        <p className={cn('flex items-center gap-1.5 text-foreground-muted', SMALL)}>
          <MessageSquare className="size-3" />
          No comments yet.
        </p>
      )}
      {open.map(card)}
      {resolved.length > 0 && (
        <button
          type="button"
          onClick={() => setShowResolved((v) => !v)}
          className={cn(
            'flex items-center gap-1 self-start text-foreground-muted hover:text-foreground',
            SMALL,
          )}
        >
          {showResolved ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          {resolved.length} resolved thread{resolved.length === 1 ? '' : 's'}
        </button>
      )}
      {showResolved && resolved.map(card)}
      {general.map(card)}
      {load.state === 'ready' && (
        <div className="flex flex-col gap-1.5">
          <textarea
            aria-label="Add a comment"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={2}
            placeholder={`Comment on the ${words.noun}…`}
            className={cn(BOX, SMALL)}
          />
          <button
            type="button"
            disabled={busy || !comment.trim()}
            onClick={() => void write({ kind: 'comment', body: comment }, () => setComment(''))}
            className={cn(
              'self-end font-semibold text-primary hover:underline disabled:opacity-50',
              SMALL,
            )}
          >
            Comment
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className={cn('text-destructive', SMALL)}>
          {error}
        </p>
      )}
      {notice && !error && (
        <p role="status" className={cn('text-foreground-muted', SMALL)}>
          {notice}
        </p>
      )}
    </div>
  );
}

/**
 * A thread's code as the diff view draws it: line numbers, +/- markers,
 * added / removed backgrounds and syntax colors (every Changes code surface
 * looks like the diff - .claude/CLAUDE.md), in the Changes font. Colors land
 * once Monaco is up; until then the rows are plain.
 */
function ThreadHunk({ path, hunk }: { path: string | null; hunk: string }) {
  const fontStyle = useChangesFontStyle();
  const parsed = useMemo(() => parseUnifiedDiff(hunk), [hunk]);
  const [tokens, setTokens] = useState<Map<DiffLine, HlToken[]> | null>(null);
  useEffect(() => {
    setTokens(null);
    if (!path || !parsed.hunks.length) return;
    let cancelled = false;
    const unsubscribe = onMonacoLoaded(() => {
      void (async () => {
        const languageId = await diffLanguageForPath(path);
        if (!languageId || cancelled) return;
        const map = new Map<DiffLine, HlToken[]>();
        for (const h of parsed.hunks) {
          for (const [line, t] of await highlightHunk(h, languageId)) map.set(line, t);
          if (cancelled) return;
        }
        if (!cancelled) setTokens(map);
      })();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [path, parsed]);
  const lines = parsed.hunks.flatMap((h) => h.lines);
  if (!lines.length) return null;
  return (
    <div
      style={fontStyle}
      className="max-h-48 overflow-auto rounded-sm border border-border bg-background py-0.5"
    >
      <div className="w-max min-w-full">
        {lines.map((line, i) => (
          <DrawerLine key={i} line={line} tokens={tokens?.get(line)} />
        ))}
      </div>
    </div>
  );
}
