import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { presentImperative } from '@renderer/lib/imperative-root';
import {
  ArrowRightLeft,
  Check,
  Circle,
  CircleSlash,
  Loader2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@renderer/components/ui/dialog';
import type { AgentSession } from '@renderer/lib/collections';
import {
  HandoverRun,
  machineOf,
  prepareHandover,
  type HandoverContext,
  type Prepared,
  type StepStatus,
} from './handover';
import { machineName, moveLabel, type HandoverBlocker } from './handover-plan';
import { candidateKey, type ProjectCandidate } from './siblings';
import { SiblingSetup } from './sibling-setup';
import { projectsCollection } from '@renderer/lib/collections';
import { localProjectFor } from '@renderer/lib/projects/linked';
import { cn } from '@renderer/lib/utils';

/**
 * "Move session to …": checks
 * both sides, lists what stands in the way, else shows the steps - each a row
 * with its state - and runs them. A failed step is retried with the same
 * button; done steps are never redone. Mounts a one-off root like
 * `confirmDialog`; resolves with the new session's id once it was opened (the
 * caller navigates), else null.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the imperative entry, like confirmDialog
export function openHandoverDialog(
  session: AgentSession,
  targetHostId: string | null,
): Promise<string | null> {
  return presentImperative<string | null>((onDone) => (
    <HandoverDialog session={session} targetHostId={targetHostId} onDone={onDone} />
  ));
}

const TEXT_13 = 'text-[length:calc(13px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

function StepIcon({ status }: { status: StepStatus }) {
  if (status === 'done')
    return <Check className="size-3.5 shrink-0 text-success" aria-label="Done" />;
  if (status === 'running')
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-label="Running" />;
  if (status === 'failed')
    return <X className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />;
  if (status === 'skipped')
    return <CircleSlash className="size-3.5 shrink-0 text-foreground-muted" aria-label="Skipped" />;
  return <Circle className="size-3.5 shrink-0 text-foreground-muted" aria-label="Pending" />;
}

export function HandoverDialog({
  session,
  targetHostId,
  onDone,
  prepare = prepareHandover,
  makeRun = (ctx) => new HandoverRun(ctx),
}: {
  session: AgentSession;
  targetHostId: string | null;
  onDone: (openedSessionId: string | null) => void;
  prepare?: (
    session: AgentSession,
    targetHostId: string | null,
    chosen?: { projectId: string; repoPath: string | null } | null,
  ) => Promise<Prepared>;
  makeRun?: (ctx: HandoverContext) => HandoverRun;
}) {
  const [open, setOpen] = useState(true);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [checking, setChecking] = useState(true);
  const [run, setRun] = useState<HandoverRun | null>(null);
  const [busy, setBusy] = useState(false);
  // The tick follows the push's outcome until the user touches it.
  const [removeWorktree, setRemoveWorktree] = useState<boolean | null>(null);
  // Read by the archive step itself: the push's default lands mid-run.
  const choiceRef = useRef<boolean | null>(null);
  const done = useRef(false);
  const target = machineOf(targetHostId);
  // Several projects on the target may be the repository: the user's pick,
  // remembered by prepareHandover.
  const [chosen, setChosen] = useState<ProjectCandidate | null>(null);
  const [choiceKey, setChoiceKey] = useState<string | null>(null);

  const check = (pick: ProjectCandidate | null = chosen): void => {
    setChecking(true);
    void prepare(
      session,
      targetHostId,
      pick ? { projectId: pick.projectId, repoPath: pick.repoPath } : null,
    )
      .then((p) => {
        setPrepared(p);
        if (p.ok) setRun(makeRun(p.ctx));
      })
      .catch((err: unknown) =>
        setPrepared({
          ok: false,
          blockers: [
            { code: 'not-repo', reason: err instanceof Error ? err.message : String(err) },
          ],
        }),
      )
      .finally(() => setChecking(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per open
  useEffect(() => check(), []);

  // Re-render on every step change.
  useSyncExternalStore(
    (l) => run?.subscribe(l) ?? (() => {}),
    () => (run ? run.steps.map((s) => `${s.status}:${s.note ?? ''}`).join('|') : ''),
  );

  const tick = removeWorktree ?? run?.removeWorktreeDefault ?? false;
  const choose = (v: boolean): void => {
    choiceRef.current = v;
    setRemoveWorktree(v);
  };

  const finish = (): void => {
    if (done.current || busy) return;
    done.current = true;
    setOpen(false);
    onDone(run?.openedSessionId ?? null);
  };

  const start = async (): Promise<void> => {
    if (!run) return;
    setBusy(true);
    try {
      await run.run({ removeWorktree: () => choiceRef.current ?? run.removeWorktreeDefault });
    } finally {
      setBusy(false);
    }
  };

  const source = prepared?.ok ? prepared.ctx.source : null;
  const blockers: HandoverBlocker[] = prepared && !prepared.ok ? prepared.blockers : [];
  const choices = prepared && !prepared.ok ? (prepared.choices ?? null) : null;
  const setup = prepared && !prepared.ok ? (prepared.setup ?? null) : null;
  const useChoice = (): void => {
    const pick = choices?.find((c) => candidateKey(c) === choiceKey) ?? null;
    if (!pick) return;
    setChosen(pick);
    check(pick);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && finish()}>
      <DialogContent showCloseButton={false} className="gap-4">
        <div className="flex items-start gap-3.5">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15">
            <ArrowRightLeft className="size-5 text-primary" />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <DialogTitle className="text-base">{moveLabel(target)}</DialogTitle>
            <p className={cn(TEXT_13, 'leading-relaxed text-foreground-muted')}>
              The branch is committed and pushed, checked out in a worktree on {machineName(target)}
              , and the session continues there.
            </p>
            {prepared?.ok && (
              <p data-testid="handover-branch" className={cn(TEXT_13, 'text-foreground')}>
                Branch <span className="font-mono">{prepared.ctx.git.branch}</span>
              </p>
            )}
          </div>
        </div>

        {checking && (
          <div className={cn(TEXT_13, 'flex items-center gap-2 text-foreground-muted')}>
            <Loader2 className="size-3.5 animate-spin" />
            Checking both sides…
          </div>
        )}

        {!checking && blockers.length > 0 && (
          <ul
            aria-label="What stands in the way"
            className="flex flex-col gap-2 rounded-md border border-border bg-muted p-3"
          >
            {blockers.map((b) => (
              <li key={b.code} className={cn(TEXT_13, 'flex items-start gap-2 text-foreground')}>
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
                {b.reason}
              </li>
            ))}
          </ul>
        )}

        {!checking && choices && (
          <div
            role="radiogroup"
            aria-label={`Project on ${machineName(target)}`}
            data-testid="handover-choices"
            className="flex flex-col gap-1 rounded-md border border-border p-2"
          >
            <p className={cn(TEXT_12, 'text-foreground-muted')}>
              More than one project on {machineName(target)} may be this repository - pick the one
              to move to.
            </p>
            {choices.map((c) => {
              const key = candidateKey(c);
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={choiceKey === key}
                  onClick={() => setChoiceKey(key)}
                  className={cn(
                    TEXT_13,
                    'flex items-center gap-2 rounded px-1.5 py-1 text-left',
                    choiceKey === key ? 'bg-primary/10' : 'hover:bg-muted',
                  )}
                >
                  <span className="font-medium text-foreground">{c.name}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground-muted">
                    {c.repoPath ?? c.path}
                  </span>
                  {c.branch && <span className="font-mono text-foreground-muted">{c.branch}</span>}
                  {c.match === 'possible' && (
                    <span className={cn(TEXT_12, 'text-warning')}>origin {c.origin}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {!checking && setup && targetHostId && (
          <SiblingSetup
            hostId={targetHostId}
            sourceFolder={setup.sourceFolder}
            originUrl={setup.originUrl}
            linkedTo={localProjectFor(session.projectId, projectsCollection.toArray)}
            onProject={() => check(null)}
          />
        )}

        {!checking && run && (
          <ol aria-label="Steps" className="flex flex-col gap-2">
            {run.steps.map((s) => (
              <li
                key={s.id}
                data-step={s.id}
                data-status={s.status}
                className="flex items-start gap-2.5"
              >
                <span className="mt-0.5">
                  <StepIcon status={s.status} />
                </span>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span
                    className={cn(
                      TEXT_13,
                      'font-medium',
                      s.status === 'skipped' ? 'text-foreground-muted' : 'text-foreground',
                    )}
                  >
                    {s.title}
                  </span>
                  {s.note && (
                    <span
                      className={cn(
                        TEXT_12,
                        'leading-snug',
                        s.status === 'failed' ? 'text-destructive' : 'text-foreground-muted',
                      )}
                    >
                      {s.note}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}

        {!checking && run && session.worktreePath && source && (
          <div className="flex items-start gap-2.5">
            <Checkbox
              checked={tick}
              disabled={busy || run.finished}
              onCheckedChange={choose}
              className="mt-0.5"
              aria-label={`Remove the worktree on ${machineName(source)}`}
            />
            <div
              className="flex cursor-pointer flex-col gap-0.5"
              onClick={() => !busy && !run.finished && choose(!tick)}
            >
              <span className={cn(TEXT_13, 'font-medium text-foreground')}>
                Remove the worktree on {machineName(source)}
              </span>
              <span className={cn(TEXT_12, 'leading-snug text-foreground-muted')}>
                Ticked once the push leaves nothing behind. The branch stays.
              </span>
            </div>
          </div>
        )}

        <DialogFooter>
          {run?.finished ? (
            <Button size="sm" autoFocus onClick={finish}>
              Open the session
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" disabled={busy} onClick={finish}>
                {run?.openedSessionId ? 'Close' : 'Cancel'}
              </Button>
              {!checking && choices && (
                <Button size="sm" disabled={!choiceKey} onClick={useChoice}>
                  Use this project
                </Button>
              )}
              {!checking && blockers.length > 0 && (
                <Button size="sm" onClick={() => check()}>
                  Check again
                </Button>
              )}
              {!checking && run && (
                <Button size="sm" disabled={busy} onClick={() => void start()}>
                  {busy ? 'Moving…' : run.failed ? 'Retry' : 'Move'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
