import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Loader2, Sparkles } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { cn } from '@renderer/lib/utils';
import { useGit } from './git-context';
import { useMergeRequests } from './merge-requests-context';
import { newMergeRequestUrl, providerWords } from './merge-requests-view';
import { draftPtyIds, draftUnavailableReason, useDraftAvailability } from './ship-drafts';
import { getDraftSettings } from './draft-settings';
import { usePersistedState } from '@renderer/lib/use-persisted-state';
import { REQUEST_DRAFT_KEY } from './request-offer';

const FIELD =
  'w-full rounded-md border border-border bg-input px-2.5 text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30';
const LABEL = 'text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground';
const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/** The remote's default branch, else main / master, else the first - never `head`. */
function pickTarget(branches: string[], head: string, defaultBranch: string | null): string {
  const targets = branches.filter((b) => b !== head);
  if (defaultBranch && targets.includes(defaultBranch)) return defaultBranch;
  return targets.find((b) => b === 'main' || b === 'master') ?? targets[0] ?? '';
}

/**
 * Open a pull request (GitHub) or merge request (GitLab) for `head` without
 * leaving the app: the target branch
 * (the remote's default first), a title, a description - prefilled from the
 * repository's template, or drafted by the user's own Claude Code from the
 * branch's commits and diff - and Draft. The checked-out branch is pushed
 * first when the remote does not have all of it ("Push and create"; a branch
 * never pushed is published to the repository's remote). The provider page
 * stays one link away.
 */
export function CreateRequestDialog({
  open,
  onOpenChange,
  head: initialHead,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The branch From starts on: the checked-out one, or the one right-clicked. */
  head: string;
}) {
  const git = useGit();
  const mrs = useMergeRequests();
  const reviewScope = useReviewScope();
  const root = git.cwd;
  const words = providerWords(mrs?.context?.provider ?? null);
  /** The remote's branches; null while loading. */
  const [branches, setBranches] = useState<string[] | null>(null);
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const [head, setHead] = useState(initialHead);
  const [base, setBase] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<string | null>(null);
  // "Open as a draft" is remembered: someone who always opens drafts ticks it once.
  const [draft, setDraft] = usePersistedState<boolean>(
    REQUEST_DRAFT_KEY,
    (raw) => raw === 'true',
    (v) => String(v),
  );
  const [drafting, setDrafting] = useState(false);
  const [waiting, setWaiting] = useState<{ title: string; description: string } | null>(null);
  const [phase, setPhase] = useState<'push' | 'create' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unavailable = draftUnavailableReason(useDraftAvailability(root));
  // What the fields hold NOW: a draft lands seconds after its click, and the
  // user may have typed meanwhile.
  const fields = useRef({ title, description });
  fields.current = { title, description };

  // Each open starts clean, on the remote's default branch.
  useEffect(() => {
    if (!open || !root) return;
    let alive = true;
    setTitle('');
    setDescription('');
    setWaiting(null);
    setError(null);
    setBranches(null);
    setHead(initialHead);
    void window.api.mergeRequests.branches(root).then((r) => {
      if (!alive) return;
      if ('error' in r) {
        setBranches([]);
        setError(r.error);
        return;
      }
      setBranches(r.branches);
      setDefaultBranch(r.defaultBranch);
      setBase(pickTarget(r.branches, initialHead, r.defaultBranch));
      setTemplate(r.template);
      if (r.template) setDescription(r.template);
    });
    return () => {
      alive = false;
    };
  }, [open, root, initialHead]);

  // From: the checked-out branch (pushed first when needed), the one asked
  // for, and every branch the remote has. Into: the remote's, never From.
  const current = git.status?.repo && !git.status.detached ? git.status.branch : null;
  const sources = [...new Set([...(current ? [current] : []), initialHead, ...(branches ?? [])])];
  const targets = (branches ?? []).filter((b) => b !== head);
  function pickHead(next: string): void {
    setHead(next);
    // A target equal to the new source moves to the next best one.
    if (base === next) setBase(pickTarget(branches ?? [], next, defaultBranch));
  }

  // The checked-out branch is pushed first when the remote lacks any of it.
  const status = git.status?.repo ? git.status : null;
  const isCurrent = status?.branch === head;
  const unpublished = isCurrent && status?.upstream == null;
  const needsPush = isCurrent && (unpublished || (status?.ahead ?? 0) > 0);
  const busy = phase !== null || git.busy !== null;
  const canCreate = !!root && !!base && title.trim().length > 0 && !busy && !drafting;
  const untouched = (text: string): boolean => !text.trim() || text === template;

  async function writeDraft(): Promise<void> {
    if (!root || !base || drafting) return;
    if (unavailable) return setError(unavailable);
    setError(null);
    setDrafting(true);
    const settings = getDraftSettings();
    try {
      const r: unknown = await window.api.ship.draftRequest({
        root,
        base,
        head,
        ptyIds: draftPtyIds(reviewScope?.getLayout() ?? null),
        model: settings.model || undefined,
        ...(settings.description ? {} : { body: false }),
      });
      const d = r as { summary?: unknown; description?: unknown; error?: unknown; code?: unknown };
      if (typeof d.error === 'string') {
        if (d.code !== 'ECANCELED') setError(d.error);
        return;
      }
      if (typeof d.summary !== 'string') return;
      const next = { title: d.summary, description: String(d.description ?? '') };
      // Never over typed text: offered beside it instead.
      if (untouched(fields.current.title) && untouched(fields.current.description)) {
        setTitle(next.title);
        if (next.description) setDescription(next.description);
      } else setWaiting(next);
    } finally {
      setDrafting(false);
    }
  }

  async function submit(): Promise<void> {
    if (!canCreate || !root) return;
    setError(null);
    try {
      if (needsPush) {
        setPhase('push');
        // Refs load only with the Changes tool open: the remote is read now if needed.
        const remote = unpublished ? await git.resolvePushRemote() : null;
        const pushed = unpublished
          ? remote
            ? await git.confirmPushUpstream(remote, head)
            : { ok: false, error: 'This repository has no remote to push to.' }
          : await git.push();
        if (!pushed.ok) {
          setError(pushed.error ?? `Could not push ${head}.`);
          return;
        }
      }
      setPhase('create');
      const r: unknown = await window.api.mergeRequests.create({
        root,
        head,
        base,
        title: title.trim(),
        description: description === template ? '' : description,
        draft,
      });
      const c = r as { number?: unknown; error?: unknown };
      if (typeof c.error === 'string') return setError(c.error);
      if (typeof c.number === 'number') mrs?.reveal(c.number);
      onOpenChange(false);
    } finally {
      setPhase(null);
    }
  }

  const webUrl = newMergeRequestUrl(mrs?.context ?? null, head);
  const host = mrs?.context?.provider === 'gitlab' ? 'GitLab' : 'GitHub';

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent showCloseButton={false} className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{words.newItem}</DialogTitle>
          <DialogDescription>
            Asks to merge <span className="font-mono text-foreground">{head}</span> into{' '}
            {base ? <span className="font-mono text-foreground">{base}</span> : 'another branch'} on{' '}
            {host}. Nothing is merged until the {words.noun} is approved and merged there.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="flex items-end gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className={LABEL}>From</span>
              <select
                aria-label="Source branch"
                value={head}
                disabled={busy}
                onChange={(e) => pickHead(e.target.value)}
                className={cn(FIELD, 'h-8 font-mono text-xs')}
              >
                {sources.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
            <ArrowRight className="mb-2 size-3.5 shrink-0 text-foreground-muted" />
            <label className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className={LABEL}>Into</span>
              <select
                aria-label="Target branch"
                value={base}
                disabled={!targets.length || busy}
                onChange={(e) => setBase(e.target.value)}
                className={cn(FIELD, 'h-8 font-mono text-xs')}
              >
                {branches === null && <option value="">Loading branches…</option>}
                {branches !== null && targets.length === 0 && (
                  <option value="">No other branch on the remote</option>
                )}
                {targets.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {needsPush && (
            <p className={cn('-mt-1 text-foreground-muted', SMALL)}>
              {unpublished
                ? `${head} is not on ${host} yet - it is pushed first.`
                : `${head} has commits ${host} does not have yet - they are pushed first.`}
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <span className={LABEL}>Title</span>
              <span className="min-w-0 flex-1" />
              {drafting ? (
                <span className={cn('flex items-center gap-1 text-foreground-muted', SMALL)}>
                  <Loader2 className="size-3 animate-spin" />
                  Drafting…
                </span>
              ) : (
                <button
                  type="button"
                  disabled={!base || busy}
                  aria-disabled={unavailable ? true : undefined}
                  onClick={() => void writeDraft()}
                  title={
                    unavailable ??
                    `Write the title and description from the branch with Claude Code (${getDraftSettings().model || 'haiku'})`
                  }
                  className={cn(
                    'flex items-center gap-1 rounded-md border border-border px-1.5 py-[2px] font-medium text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50',
                    SMALL,
                  )}
                >
                  <Sparkles className="size-3" />
                  Draft
                </button>
              )}
            </div>
            <input
              aria-label="Title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
              placeholder="What this branch does"
              spellCheck={false}
              autoFocus
              className={cn(FIELD, 'h-8 text-xs')}
            />
          </div>
          <label className="flex flex-col gap-1.5">
            <span className={LABEL}>Description</span>
            <textarea
              aria-label="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What changed and why (Markdown)"
              spellCheck={false}
              rows={8}
              className={cn(FIELD, 'resize-y py-2 font-mono', SMALL)}
            />
          </label>
          {waiting && (
            <div className={cn('flex items-center gap-2', SMALL)}>
              <span className="min-w-0 flex-1 truncate font-mono text-foreground-muted">
                {waiting.title}
              </span>
              <button
                type="button"
                onClick={() => {
                  setTitle(waiting.title);
                  setDescription(waiting.description);
                  setWaiting(null);
                }}
                className="shrink-0 font-semibold text-primary hover:underline"
              >
                Use draft
              </button>
              <button
                type="button"
                onClick={() => setWaiting(null)}
                className="shrink-0 text-foreground-muted hover:text-foreground"
              >
                Dismiss
              </button>
            </div>
          )}
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={draft} onCheckedChange={(v) => setDraft(v === true)} />
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
              Open as a draft
            </span>
          </label>
          {error && (
            <p role="alert" className={cn('text-destructive', SMALL)}>
              {error}
            </p>
          )}
        </div>
        <DialogFooter className="items-center">
          {webUrl && (
            <button
              type="button"
              onClick={() => window.open(webUrl, '_blank')}
              className={cn(
                'mr-auto text-foreground-muted hover:text-foreground hover:underline',
                SMALL,
              )}
            >
              Open on {host} instead
            </button>
          )}
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!canCreate} onClick={() => void submit()}>
            {phase === 'push'
              ? 'Pushing…'
              : phase === 'create'
                ? 'Creating…'
                : needsPush
                  ? 'Push and create'
                  : 'Create'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
