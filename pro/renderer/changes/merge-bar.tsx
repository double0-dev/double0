import { useCallback, useEffect, useState } from 'react';
import { GitMerge, Loader2, TriangleAlert } from 'lucide-react';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { cn } from '@renderer/lib/utils';
import { useGit } from './git-context';
import { useMergeRequests } from './merge-requests-context';
import {
  mergeMethodLabel,
  providerWords,
  type MergeDetail,
  type MergeMethod,
  type MergeRequest,
  type MergeRequestsContext,
} from './merge-requests-view';

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
/** While checks run or an auto-merge is armed, the state is asked again this often. */
const LIVE_POLL_MS = 30_000;
/** A provider still working out mergeability is asked again sooner. */
const PENDING_POLL_MS = 4_000;

type Load =
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | { state: 'ready'; detail: MergeDetail };

/**
 * The request panel's merge bar: what
 * the provider says about merging right now, and the one button that fits -
 * Merge (with the methods the repository allows), Merge when checks pass,
 * Cancel auto-merge, or Mark ready for a draft. Blocked requests list the
 * provider's reasons; nothing is bypassed. A merge sends the head the bar
 * showed, so commits pushed since are never merged unseen.
 */
export function MergeBar({
  mr,
  context,
}: {
  mr: MergeRequest;
  context: MergeRequestsContext | null;
}) {
  const git = useGit();
  const mrs = useMergeRequests();
  const root = git.cwd;
  const words = providerWords(context?.provider ?? null);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [method, setMethod] = useState<MergeMethod | null>(null);
  const [deleteBranch, setDeleteBranch] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!root) return;
    let alive = true;
    void window.api.mergeRequests.detail(root, mr.number).then((r) => {
      if (!alive) return;
      if ('error' in r) setLoad({ state: 'error', error: r.error });
      else setLoad({ state: 'ready', detail: r });
    });
    return () => {
      alive = false;
    };
  }, [root, mr.number, tick]);

  // A new request starts on the repository's preferred method, its own default for the branch.
  useEffect(() => {
    setMethod(null);
    setDeleteBranch(null);
    setError(null);
    setLoad({ state: 'loading' });
  }, [mr.number]);

  const detail = load.state === 'ready' ? load.detail : null;
  const live =
    !!detail && (detail.pending || detail.autoMerge.enabled || detail.autoMerge.available);
  useEffect(() => {
    if (!live) return;
    const timer = setTimeout(reload, detail?.pending ? PENDING_POLL_MS : LIVE_POLL_MS);
    return () => clearTimeout(timer);
  }, [live, detail, reload]);

  if (!root) return null;
  if (load.state === 'loading') {
    return (
      <p className={cn('flex items-center gap-1.5 text-foreground-muted', SMALL)}>
        <Loader2 className="size-3 animate-spin" />
        Checking whether it can be merged…
      </p>
    );
  }
  if (load.state === 'error') {
    return <p className={cn('text-foreground-muted', SMALL)}>{load.error}</p>;
  }
  const d = load.detail;
  const chosen = method && d.methods.includes(method) ? method : (d.methods[0] ?? null);
  const removeBranch = deleteBranch ?? d.deleteBranch.checked;

  async function act(run: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const r = await run();
      const e = (r as { error?: unknown; code?: unknown } | null)?.error;
      if (typeof e === 'string') {
        setError(e);
        // A moved head: show the new state, so the next merge is of what is shown.
        if ((r as { code?: unknown }).code === 'EMOVED') reload();
        return;
      }
      reload();
      mrs?.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function merge(auto: boolean): Promise<void> {
    if (!chosen || !root) return;
    const ok = await confirmDialog({
      title: auto
        ? `Merge ${words.sigil}${mr.number} when its checks pass?`
        : `Merge ${words.sigil}${mr.number} into ${mr.targetBranch}?`,
      description: auto
        ? `${context?.provider === 'gitlab' ? 'GitLab' : 'GitHub'} merges it (${mergeMethodLabel(chosen, context?.provider ?? null).toLowerCase()}) as soon as every required check passes.`
        : `${mergeMethodLabel(chosen, context?.provider ?? null)}: ${mr.sourceBranch} → ${mr.targetBranch}${removeBranch && d.deleteBranch.offered ? `, then ${mr.sourceBranch} is deleted on the remote` : ''}.`,
      confirmLabel: auto ? 'Merge when checks pass' : 'Merge',
    });
    if (!ok) return;
    await act(async () => {
      const r = await window.api.mergeRequests.merge({
        root,
        number: mr.number,
        method: chosen,
        sha: d.headSha,
        deleteBranch: removeBranch && d.deleteBranch.offered,
        auto,
      });
      // The merge lands on the remote: bring the clone up to date quietly,
      // and offer to leave a checked-out branch that is now merged.
      if (!('error' in r) && r.merged) {
        void git.fetchRemote();
        const current = git.status?.repo && !git.status.detached ? git.status.branch : null;
        if (current === mr.sourceBranch) mrs?.noteMerged(mr.sourceBranch, mr.targetBranch);
      }
      return r;
    });
  }

  const button = (label: string, onClick: () => void, primary = true) => (
    <button
      type="button"
      disabled={busy || git.busy !== null}
      onClick={onClick}
      className={cn(
        'flex min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 py-2 text-xs font-semibold transition-colors disabled:opacity-50',
        primary
          ? 'bg-primary text-primary-foreground hover:bg-primary-hover'
          : 'border border-border text-foreground hover:border-border-strong',
      )}
    >
      {busy && <Loader2 className="size-3 animate-spin" />}
      {label}
    </button>
  );

  return (
    <div className="flex flex-col gap-2">
      {d.blockers.length > 0 && !d.autoMerge.enabled && (
        <ul className="flex flex-col gap-1">
          {d.blockers.map((b) => (
            <li key={b} className={cn('flex items-start gap-1.5 text-foreground-muted', SMALL)}>
              <TriangleAlert className="mt-px size-3 shrink-0 text-warning" />
              {b}
            </li>
          ))}
        </ul>
      )}
      {d.autoMerge.enabled && (
        <p className={cn('flex items-center gap-1.5 text-foreground', SMALL)}>
          <GitMerge className="size-3 shrink-0 text-primary" />
          Will merge when its checks pass.
        </p>
      )}
      {(d.mergeable || d.autoMerge.available) && !d.autoMerge.enabled && d.methods.length > 1 && (
        <select
          aria-label="Merge method"
          value={chosen ?? ''}
          disabled={busy}
          onChange={(e) => setMethod(e.target.value as MergeMethod)}
          className="h-7 w-full rounded-md border border-border bg-input px-2 text-xs text-foreground outline-none"
        >
          {d.methods.map((m) => (
            <option key={m} value={m}>
              {mergeMethodLabel(m, context?.provider ?? null)}
            </option>
          ))}
        </select>
      )}
      {(d.mergeable || d.autoMerge.available) && !d.autoMerge.enabled && d.deleteBranch.offered && (
        <label className="flex cursor-pointer items-center gap-2">
          <Checkbox checked={removeBranch} onCheckedChange={(v) => setDeleteBranch(v === true)} />
          <span className={cn('text-foreground', SMALL)}>
            Delete <span className="font-mono">{mr.sourceBranch}</span> after merging
          </span>
        </label>
      )}
      <div className="flex gap-2">
        {d.draft
          ? button(
              'Mark ready for review',
              () => void act(() => window.api.mergeRequests.markReady(root, mr.number)),
            )
          : d.autoMerge.enabled
            ? button(
                'Cancel auto-merge',
                () => void act(() => window.api.mergeRequests.cancelAutoMerge(root, mr.number)),
                false,
              )
            : d.mergeable
              ? button(`Merge into ${mr.targetBranch}`, () => void merge(false))
              : d.autoMerge.available
                ? button('Merge when checks pass', () => void merge(true))
                : d.rebaseable
                  ? button(
                      `Rebase on ${mr.targetBranch}`,
                      () => void act(() => window.api.mergeRequests.rebase(root, mr.number)),
                    )
                  : null}
      </div>
      {error && (
        <p role="alert" className={cn('text-destructive', SMALL)}>
          {error}
        </p>
      )}
    </div>
  );
}
