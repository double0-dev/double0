import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Sparkles, TriangleAlert } from 'lucide-react';
import type { GitFileStatus } from '@renderer/lib/git/types';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { cn } from '@renderer/lib/utils';
import { useGit } from './git-context';
import { changesKey, useRememberedState } from './remembered';
import {
  cancelCommitDraft,
  dismissCommitDraft,
  draftPtyIds,
  splitCommitMessage,
  startCommitDraft,
  draftUnavailableReason,
  showDraftError,
  takeCommitDraft,
  useCommitDraft,
  useDraftAvailability,
} from './ship-drafts';
import { getDraftSettings } from './draft-settings';
import { RequestOfferBar } from './request-offer-bar';

/**
 * The session drawer's commit box: the drawer
 * has no staging, so it stages and commits EVERY change it lists - "Stage &
 * commit" - and "Stage, commit & push" then pushes the branch. A branch with no upstream yet (a
 * session's own worktree branch) is published to the repository's remote
 * under its own name: the first-push prompt lives in the Changes graph, which
 * is not on screen here. The message is one box - the first line the
 * summary, the rest the description - and Draft writes it from all the
 * changes, untracked files included.
 */

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

export function DrawerCommitBar({ files }: { files: GitFileStatus[] }) {
  const git = useGit();
  const cwd = git.cwd;
  const reviewScope = useReviewScope();
  const [message, setMessage] = useRememberedState(changesKey(cwd, 'drawer', 'message'), '');
  const draft = useCommitDraft(cwd, true);
  const [phase, setPhase] = useState<'commit' | 'push' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);

  const status = git.status;
  const branch = status?.repo ? status.branch : null;
  const { summary, description } = splitCommitMessage(message);
  const conflicted = files.some((f) => f.conflicted);
  const idle = git.busy === null && phase === null;
  const canCommit =
    files.length > 0 && summary.length > 0 && idle && !conflicted && !status?.operation;
  const canDraft = cwd !== null && files.length > 0 && idle && draft.status !== 'running';

  const apply = useCallback(() => {
    if (!cwd) return;
    const text = takeCommitDraft(cwd, true);
    if (!text) return;
    setMessage(text.description ? `${text.summary}\n\n${text.description}` : text.summary);
    requestAnimationFrame(() => boxRef.current?.focus());
  }, [cwd, setMessage]);
  useEffect(() => {
    if (draft.status === 'ready' && message.trim() === '') apply();
  }, [draft.status, message, apply]);

  // Claude Code where the repository lives - the button says so before a click.
  const unavailable = draftUnavailableReason(useDraftAvailability(cwd));
  function requestDraft(): void {
    if (!cwd || !canDraft) return;
    // Unavailable: say why under the box instead of running.
    if (unavailable) return showDraftError(cwd, true, unavailable);
    void startCommitDraft({
      root: cwd,
      amend: false,
      all: true,
      ptyIds: draftPtyIds(reviewScope?.getLayout() ?? null),
      model: getDraftSettings().model,
      description: getDraftSettings().description,
    });
  }

  /** A branch the remote has never seen, published under its own name. */
  async function publish(name: string): Promise<{ ok: boolean; error: string | null }> {
    const remote = await git.resolvePushRemote();
    return remote
      ? git.confirmPushUpstream(remote, name)
      : { ok: false, error: 'This repository has no remote to push to.' };
  }

  async function commit(push: boolean): Promise<void> {
    if (!canCommit || !cwd) return;
    setError(null);
    setPhase('commit');
    try {
      const staged = await git.stagePaths(
        files.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path])),
      );
      if (!staged.ok) return setError(staged.error ?? 'Could not stage the changes.');
      const committed = await git.commit(summary, description);
      if (!committed.ok) return setError(committed.error ?? 'The commit failed.');
      setMessage('');
      // A draft still waiting was for the changes just committed.
      dismissCommitDraft(cwd, true);
      if (!push || !branch) return;
      setPhase('push');
      const pushed =
        status?.repo && status.upstream == null ? await publish(branch) : await git.push();
      if (!pushed.ok && pushed.error) setError(`Committed, but the push failed: ${pushed.error}`);
    } finally {
      setPhase(null);
    }
  }

  // With nothing left to commit the box goes, but a push just made may still
  // carry the request offer. The bar stays mounted and draws its own frame:
  // Create puts the offer away, and a wrapper keyed on the offer unmounted
  // the dialog Create had just opened.
  if (files.length === 0 && phase === null && error === null) {
    return <RequestOfferBar frame="flex shrink-0 flex-col border-t border-border px-3 py-2" />;
  }

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
          COMMIT
        </span>
        <span className="min-w-0 flex-1" />
        {draft.status === 'running' ? (
          <>
            <span className={cn('flex items-center gap-1 text-foreground-muted', SMALL)}>
              <Loader2 className="size-3 animate-spin" />
              Drafting…
            </span>
            <button
              type="button"
              onClick={() => cwd && cancelCommitDraft(cwd, true)}
              className={cn('font-medium text-foreground-muted hover:text-foreground', SMALL)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={!canDraft}
            onClick={requestDraft}
            aria-disabled={unavailable ? true : undefined}
            title={
              unavailable ??
              `Write a message from all the changes with Claude Code (${getDraftSettings().model || 'haiku'})`
            }
            className={cn(
              'flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-[2px] font-medium text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50',
              SMALL,
            )}
          >
            <Sparkles className="size-3" />
            Draft
          </button>
        )}
      </div>
      <textarea
        ref={boxRef}
        aria-label="Commit message"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          // ⌘↵ / Ctrl+↵ commits, as in a message box anywhere.
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void commit(false);
          }
        }}
        placeholder="Commit message - the first line is the summary"
        spellCheck={false}
        rows={3}
        className={cn(
          'w-full resize-none rounded-md border border-border bg-input px-2 py-1.5 font-mono text-foreground outline-none placeholder:text-foreground-muted focus:border-border-strong',
          SMALL,
        )}
      />
      {draft.status === 'ready' && message.trim() !== '' && (
        <div className={cn('flex items-center gap-2', SMALL)}>
          <span className="min-w-0 flex-1 truncate font-mono text-foreground-muted">
            {draft.draft.summary}
          </span>
          <button
            type="button"
            onClick={apply}
            className="shrink-0 font-semibold text-primary hover:underline"
          >
            Use draft
          </button>
          <button
            type="button"
            onClick={() => cwd && dismissCommitDraft(cwd, true)}
            className="shrink-0 text-foreground-muted hover:text-foreground"
          >
            Dismiss
          </button>
        </div>
      )}
      {(draft.status === 'error' || error) && (
        <div role="alert" className="flex items-start gap-1.5">
          <TriangleAlert className="mt-px size-3 shrink-0 text-destructive" />
          <p className={cn('min-w-0 flex-1 leading-snug text-foreground-muted', SMALL)}>
            {error ?? (draft.status === 'error' ? draft.error : '')}
          </p>
          <button
            type="button"
            onClick={() => {
              setError(null);
              if (cwd) dismissCommitDraft(cwd, true);
            }}
            className={cn('shrink-0 text-foreground-muted hover:text-foreground', SMALL)}
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="flex gap-1.5">
        <button
          type="button"
          disabled={!canCommit}
          onClick={() => void commit(false)}
          title="Stages every change listed above, then commits them"
          className={cn(
            'min-w-0 flex-1 truncate whitespace-nowrap rounded-md border border-border px-2 py-1.5 font-semibold text-foreground transition-colors hover:border-border-strong disabled:cursor-default disabled:opacity-50',
            SMALL,
          )}
        >
          {phase === 'commit' ? 'Committing…' : 'Stage & commit'}
        </button>
        <button
          type="button"
          disabled={!canCommit || !branch}
          onClick={() => void commit(true)}
          title={
            !branch
              ? 'Not on a branch'
              : status?.repo && status.upstream == null
                ? `Stages every change, commits, then publishes ${branch}${git.tagRemote ? ` to ${git.tagRemote}` : ''}`
                : `Stages every change, commits, then pushes to ${status?.repo ? status.upstream : 'the remote'}`
          }
          className={cn(
            'min-w-0 flex-1 truncate whitespace-nowrap rounded-md bg-primary px-2 py-1.5 font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-default disabled:opacity-50',
            SMALL,
          )}
        >
          {phase === 'push' ? 'Pushing…' : 'Stage, commit & push'}
        </button>
      </div>
      {conflicted && (
        <p className={cn('text-foreground-muted', SMALL)}>
          Resolve the conflicts in Changes before committing.
        </p>
      )}
      <RequestOfferBar />
    </div>
  );
}
