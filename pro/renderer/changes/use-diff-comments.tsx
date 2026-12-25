import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { useGit } from './git-context';
import { useReviewDraft } from './review-draft';
import type { ParsedDiff } from '@renderer/lib/git/diff';
import { anchorFromRange, locateAnchor, type AnchorLocation, type ReviewBase } from './anchor';
import { agentRelativePath, type ReviewComment } from './review-prompt';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { useRepoTopLevel } from './use-repo-toplevel';
import {
  SYSTEM_SANS_STACK,
  appFontSettings,
  resolveUiFontCss,
} from '@renderer/lib/settings/ui-font-settings';
import {
  addReviewComment,
  newCommentId,
  removeReviewComment,
  sendReview,
  sendSingleComment,
  useSessionReview,
} from './review-store';
import { CommentCard, CommentComposer, type Draft } from './diff-comments';

// The comment state of one file's diff;
// the pieces it renders are in diff-comments.tsx.

/**
 * The diff body runs on the Changes font (it rebinds `--font-sans` to it), so
 * the cards inside it name the app font themselves - live, like the rest of
 * the UI when the font setting changes.
 */
function useAppFont(): CSSProperties {
  const { fontFamily } = appFontSettings.useValue();
  return useMemo(
    () => ({ fontFamily: resolveUiFontCss(fontFamily) ?? SYSTEM_SANS_STACK }),
    [fontFamily],
  );
}

export type DiffComments = {
  /** The line is inside the composer's selection (draws the primary bar). */
  isSelected: (hunk: number, line: number) => boolean;
  /** Gutter "+" click: comment on this line; with ⇧, stretch the open
   * composer's selection to it (same hunk). */
  pick: (hunk: number, line: number, extend: boolean) => void;
  /**
   * Composer and cards to render right after this line - keyed elements for
   * the diff's ONE flat row list (see `DiffComments` users): the composer is
   * always `composer`, so React moves it, text field and all, when the agent's
   * edits shift its lines, rename its hunk or drop it to the outdated end.
   */
  after: (hunk: number, line: number) => ReactNode[];
  /** Comments sitting in a hunk - the badge on a collapsed hunk's header. */
  hunkCount: (hunk: number) => number;
  /** Cards whose lines are gone from this diff (same comparison), plus a
   * composer whose lines vanished while typing. */
  outdated: ReactNode[];
};

/**
 * Comment state for one file's diff, or null when the diff is outside a
 * session (nothing to send to). `inset` lines the cards up with the code
 * column of the surface.
 */
export function useDiffComments({
  path,
  base,
  parsed,
  inset,
}: {
  path: string;
  base: ReviewBase;
  parsed: ParsedDiff | null;
  inset: string;
}): DiffComments | null {
  const scope = useReviewScope();
  const git = useGit();
  const review = useSessionReview(scope?.sessionId ?? null);
  // In the session's store, not here: the drawer unmounts a file's diff when
  // another file is expanded, and the comment being typed must survive that.
  const [kept, setDraft] = useReviewDraft(scope?.sessionId ?? null);
  const font = useAppFont();
  // Asked only where comments are on (a diff outside a session never sends).
  const repoTop = useRepoTopLevel(scope ? (git.cwd ?? null) : null);
  // The Changes tool reuses one diff view as you switch files (or flip a file
  // between staged and unstaged): a composer belongs to the file and the
  // comparison it was opened on, and is simply not there for any other.
  const draft = kept && kept.anchor.path === path && kept.anchor.base === base ? kept : null;

  const draftLoc = draft ? locateAnchor(draft.anchor, parsed) : null;
  const placed = useMemo(() => {
    const here: { comment: ReviewComment; loc: AnchorLocation }[] = [];
    const gone: ReviewComment[] = [];
    for (const comment of review.comments) {
      if (comment.anchor.path !== path) continue;
      const loc = locateAnchor(comment.anchor, parsed);
      if (loc) here.push({ comment, loc });
      // Only this comparison can tell its lines are gone: another one (the
      // drawer vs the staged diff) may simply not show them.
      else if (parsed && comment.anchor.base === base) gone.push(comment);
    }
    return { here, gone };
  }, [review.comments, path, base, parsed]);

  if (!scope) return null;
  const sessionId = scope.sessionId;

  const toComment = (d: Draft): ReviewComment => ({
    id: newCommentId(),
    anchor: d.anchor,
    body: d.text.trim(),
    displayPath: agentRelativePath(d.anchor.path, repoTop ?? git.cwd ?? null, scope.agentCwd),
  });

  const addToReview = (): void => {
    if (!draft || !draft.text.trim()) return;
    addReviewComment(sessionId, toComment(draft));
    setDraft(null);
  };

  const sendNow = async (): Promise<void> => {
    if (!draft || !draft.text.trim() || draft.sending) return;
    const current = draft;
    setDraft({ ...current, sending: true, error: null });
    const res = await sendSingleComment(sessionId, scope.getLayout(), toComment(current));
    // A file switch meanwhile may have replaced the draft - touch only this one.
    setDraft((d) =>
      d?.anchor !== current.anchor
        ? d
        : 'ok' in res
          ? null
          : { ...d, sending: false, error: res.error },
    );
  };

  const addAndSendAll = (): void => {
    if (!draft || !draft.text.trim()) return;
    addReviewComment(sessionId, toComment(draft));
    setDraft(null);
    void sendReview(sessionId, scope.getLayout());
  };

  const composer = draft && (
    <CommentComposer
      key="composer"
      draft={draft}
      fileName={path.split('/').pop() ?? path}
      inset={inset}
      font={font}
      onChange={(text) => setDraft({ ...draft, text, error: null })}
      onClose={() => setDraft(null)}
      onAdd={addToReview}
      onSend={() => void sendNow()}
      onSendAll={addAndSendAll}
    />
  );

  return {
    isSelected: (h, i) =>
      !!draftLoc && draftLoc.hunk === h && i >= draftLoc.from && i <= draftLoc.to,
    pick: (h, i, extend) => {
      const hunk = parsed?.hunks[h];
      // A comment on its way keeps its lines (and its text) until it lands.
      if (!hunk || draft?.sending) return;
      const stretch = extend && draftLoc && draftLoc.hunk === h;
      const from = stretch ? Math.min(draftLoc.from, i) : i;
      const to = stretch ? Math.max(draftLoc.to, i) : i;
      setDraft({
        anchor: anchorFromRange(path, base, hunk, from, to),
        text: draft?.text ?? '',
        sending: false,
        error: null,
      });
    },
    after: (h, i) => {
      const nodes: ReactNode[] = [];
      if (draftLoc && draftLoc.hunk === h && draftLoc.to === i) nodes.push(composer);
      for (const { comment, loc } of placed.here) {
        if (loc.hunk === h && loc.to === i) {
          nodes.push(
            <CommentCard
              key={`comment:${comment.id}`}
              comment={comment}
              inset={inset}
              font={font}
              onDelete={() => removeReviewComment(sessionId, comment.id)}
            />,
          );
        }
      }
      return nodes;
    },
    // The open composer counts too: collapsing its hunk must not hide it silently.
    hunkCount: (h) =>
      placed.here.filter((p) => p.loc.hunk === h).length + (draftLoc?.hunk === h ? 1 : 0),
    outdated: [
      ...(draft && !draftLoc ? [composer] : []),
      ...placed.gone.map((comment) => (
        <CommentCard
          key={`comment:${comment.id}`}
          comment={comment}
          outdated
          inset={inset}
          font={font}
          onDelete={() => removeReviewComment(sessionId, comment.id)}
        />
      )),
    ],
  };
}
