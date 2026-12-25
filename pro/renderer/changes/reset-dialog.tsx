import { useState } from 'react';
import { Button } from '@renderer/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { resetLeaving } from './history-actions';
import type { GitResetMode } from '@renderer/lib/git/types';
import { cn } from '@renderer/lib/utils';

const MODES: { mode: GitResetMode; name: string; title: string }[] = [
  { mode: 'soft', name: 'Soft', title: '- keep the changes staged' },
  { mode: 'mixed', name: 'Mixed', title: '- keep the changes unstaged' },
  { mode: 'hard', name: 'Hard', title: '- discard the changes' },
];

/**
 * Move the checked-out branch to a commit.
 * Three radio cards; Mixed is the
 * default every time the dialog opens - it loses nothing. Hard turns the
 * action destructive and names what it throws away; the dialog is the
 * confirm, nothing asks again.
 */
export function ResetDialog({
  open,
  onOpenChange,
  onReset,
  branch,
  target,
  leaving,
  uncommitted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReset: (mode: GitResetMode) => void;
  /** The branch that moves. */
  branch: string;
  /** Where it moves to (short sha). */
  target: string;
  /** Commits the branch stops containing; null = unknown. */
  leaving: number | null;
  /** Changed files in the working tree - what Hard throws away with it. */
  uncommitted: number;
}) {
  const [mode, setMode] = useState<GitResetMode>('mixed');

  function close(next: boolean): void {
    if (!next) setMode('mixed');
    onOpenChange(next);
  }

  const files = `${uncommitted} changed file${uncommitted === 1 ? '' : 's'}`;
  const desc: Record<GitResetMode, string> = {
    soft: `The commits' changes wait in STAGED, ready to commit again.${
      uncommitted > 0 ? ` Your ${files} stay as they are.` : ''
    }`,
    mixed:
      uncommitted > 0
        ? `The commits' changes join your ${files} in UNSTAGED. Nothing is lost.`
        : "The commits' changes land in UNSTAGED. Nothing is lost.",
    hard: `Throws away the commits${
      uncommitted > 0
        ? ` and your ${uncommitted} uncommitted change${uncommitted === 1 ? '' : 's'}`
        : ''
    }. This cannot be undone.`,
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Reset {branch}</DialogTitle>
          <DialogDescription>
            Moves the branch to <span className="font-mono text-foreground">{target}</span>.
            {resetLeaving(leaving)}
          </DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Reset mode" className="flex flex-col gap-2">
          {MODES.map((m) => {
            const on = mode === m.mode;
            const danger = m.mode === 'hard';
            return (
              <button
                key={m.mode}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setMode(m.mode)}
                className={cn(
                  'flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                  on
                    ? danger
                      ? 'border-destructive bg-destructive/[0.08]'
                      : 'border-primary bg-accent'
                    : 'border-border hover:border-border-strong',
                )}
              >
                <span
                  className={cn(
                    'mt-px flex size-4 shrink-0 items-center justify-center rounded-full border bg-input',
                    on
                      ? danger
                        ? 'border-destructive'
                        : 'border-primary'
                      : 'border-border-strong',
                  )}
                >
                  {on && (
                    <span
                      className={cn(
                        'size-[7px] rounded-full',
                        danger ? 'bg-destructive' : 'bg-primary',
                      )}
                    />
                  )}
                </span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span
                    className={cn(
                      'text-[length:calc(12px*var(--ui-font-scale,1))]',
                      danger ? 'text-destructive' : 'text-foreground',
                    )}
                  >
                    <span className="font-semibold">{m.name}</span> {m.title}
                  </span>
                  <span className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
                    {desc[m.mode]}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant={mode === 'hard' ? 'destructive' : 'default'}
            onClick={() => {
              onReset(mode);
              close(false);
            }}
          >
            {mode === 'hard' ? 'Reset and discard' : 'Reset'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
