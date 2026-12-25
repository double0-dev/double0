import { useState } from 'react';
import { GitMerge, GitPullRequestCreateArrow } from 'lucide-react';
import { useGit } from './git-context';
import { cn } from '@renderer/lib/utils';
import { isWithin } from '@renderer/lib/path-within';
import { useMergeRequests } from './merge-requests-context';
import { providerWords } from './merge-requests-view';
import { CreateRequestDialog } from './create-request-dialog';

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/**
 * "ship-flow-plan is on GitHub - open a pull request?" after a clean push of
 * a branch with no open request: once
 * per branch, under the commit box and in the session drawer. Create opens
 * the create dialog on that branch; either answer puts the offer away.
 */
export function RequestOfferBar({ className, frame }: { className?: string; frame?: string }) {
  const mrs = useMergeRequests();
  const [dialogFor, setDialogFor] = useState<string | null>(null);
  const branch = mrs?.offer ?? null;
  if (mrs?.merged) {
    const offer = <MergedOffer className={className} />;
    return frame ? <div className={frame}>{offer}</div> : offer;
  }
  if (!mrs || (!branch && !dialogFor)) return null;
  const words = providerWords(mrs.context?.provider ?? null);
  const host = mrs.context?.provider === 'gitlab' ? 'GitLab' : 'GitHub';
  const bar = branch && (
    <div
      role="status"
      className={cn(
        'flex items-center gap-2 rounded-md border border-primary/30 bg-primary/[0.08] px-2.5 py-1.5',
        SMALL,
        className,
      )}
    >
      <GitPullRequestCreateArrow className="size-3 shrink-0 text-primary" />
      <span className="min-w-0 flex-1 text-foreground">
        <span className="font-mono">{branch}</span> is on {host}. Open a {words.noun}?
      </span>
      <button
        type="button"
        onClick={() => {
          setDialogFor(branch);
          mrs.dismissOffer();
        }}
        className="shrink-0 font-semibold text-primary hover:underline"
      >
        Create
      </button>
      <button
        type="button"
        onClick={mrs.dismissOffer}
        className="shrink-0 text-foreground-muted hover:text-foreground"
      >
        Dismiss
      </button>
    </div>
  );
  return (
    <>
      {bar && (frame ? <div className={frame}>{bar}</div> : bar)}
      {dialogFor && (
        <CreateRequestDialog
          open
          onOpenChange={(next) => !next && setDialogFor(null)}
          head={dialogFor}
        />
      )}
    </>
  );
}

/**
 * "export-dialog was merged into main. Switch to main and pull?" - after a
 * merge from the panel of the branch checked out here.
 * Never by itself, and only on a clean tree: a switch
 * would carry the changes along or refuse.
 */
function MergedOffer({ className }: { className?: string }) {
  const mrs = useMergeRequests();
  const git = useGit();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const merged = mrs?.merged;
  if (!mrs || !merged) return null;
  const dirty = (git.status?.files.length ?? 0) > 0;
  // A worktree session's target is usually checked out in the project's own
  // folder, and git refuses a second checkout of it: say where it is
  // instead of offering a switch that fails.
  const here = git.cwd ?? '';
  // Equal folders, not containment: worktrees live inside the project folder.
  const isHere = (path: string): boolean => isWithin(path, here) && isWithin(here, path);
  const elsewhere =
    git.refs?.worktrees.find((w) => w.branch === merged.target && !isHere(w.path)) ?? null;
  async function switchAndPull(): Promise<void> {
    if (!merged || busy) return;
    setBusy(true);
    setError(null);
    try {
      const switched = await git.checkout(merged.target);
      if (!switched.ok) return setError(switched.error ?? `Could not switch to ${merged.target}.`);
      const pulled = await git.pull();
      if (!pulled.ok) return setError(pulled.error ?? `Switched, but the pull failed.`);
      mrs?.dismissMerged();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      role="status"
      className={cn(
        'flex flex-col gap-1 rounded-md border border-primary/30 bg-primary/[0.08] px-2.5 py-1.5',
        SMALL,
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <GitMerge className="mt-[3px] size-3 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 text-foreground">
          <span className="font-mono">{merged.source}</span> was merged into{' '}
          <span className="font-mono">{merged.target}</span>
          {elsewhere ? (
            <>
              , checked out in <span className="font-mono">{elsewhere.name}</span>.
            </>
          ) : (
            '.'
          )}
        </span>
      </div>
      <div className="flex items-center gap-3 pl-5">
        {!elsewhere && (
          <button
            type="button"
            disabled={busy || dirty || git.busy !== null}
            title={dirty ? 'Commit or stash your changes first' : undefined}
            onClick={() => void switchAndPull()}
            className="shrink-0 font-semibold text-primary hover:underline disabled:opacity-50"
          >
            {busy ? 'Switching…' : `Switch to ${merged.target} and pull`}
          </button>
        )}
        <button
          type="button"
          onClick={mrs.dismissMerged}
          className="shrink-0 text-foreground-muted hover:text-foreground"
        >
          Dismiss
        </button>
      </div>
      {dirty && !elsewhere && (
        <span className="text-foreground-muted">Commit or stash your changes to switch.</span>
      )}
      {error && <span className="text-destructive">{error}</span>}
    </div>
  );
}
