import { useEffect, useState } from 'react';
import { Check, ChevronDown, Cloud } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { normalizeBranchName, validateBranchName } from '@renderer/lib/git/branch-name';
import { cn } from '@renderer/lib/utils';

const FIELD_CLASS =
  'h-8 w-full rounded-md border bg-input px-2.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:ring-2 focus-visible:ring-ring/30';

/**
 * Rename a local branch.
 * The name follows the New branch dialog's rules - lowercased as
 * typed, git's ref-name rules, not taken - and is checked as it is typed.
 * A branch on the remote gets a hint that the remote keeps the old name.
 */
export function RenameBranchDialog({
  open,
  onOpenChange,
  branch,
  existing,
  onRemote,
  onRename,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branch: string;
  /** Every local branch - a taken name is refused in the field. */
  existing: readonly string[];
  /** The branch's upstream (e.g. `origin/fix-auth-tokens`), for the hint. */
  onRemote: string | null;
  onRename: (to: string) => void;
}) {
  const [name, setName] = useState(branch);
  useEffect(() => {
    if (open) setName(branch);
  }, [open, branch]);
  const trimmed = name.trim();
  const error =
    trimmed && trimmed !== branch ? validateBranchName(trimmed, existing, branch) : null;
  const canRename = trimmed !== '' && trimmed !== branch && error == null;

  function submit(): void {
    if (!canRename) return;
    onRename(trimmed);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Rename branch</DialogTitle>
          <DialogDescription>
            Renames <span className="font-mono text-foreground">{branch}</span> here.
          </DialogDescription>
        </DialogHeader>
        <label className="flex flex-col gap-1.5">
          <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
            New name
          </span>
          <input
            value={name}
            onChange={(e) => setName(normalizeBranchName(e.target.value))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
            }}
            spellCheck={false}
            autoFocus
            aria-invalid={error != null}
            className={cn(
              FIELD_CLASS,
              error ? 'border-destructive' : 'border-border focus-visible:border-ring',
            )}
          />
          {error ? (
            <span
              role="alert"
              className="text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive"
            >
              {error}
            </span>
          ) : onRemote ? (
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {branch} is on {onRemote.split('/')[0]} - the remote branch keeps its old name.
            </span>
          ) : null}
        </label>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canRename} onClick={submit}>
            Rename
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Point a local branch at a remote-tracking branch:
 * every remote branch in a picker, the
 * current upstream named under it, and Unset upstream while one is set.
 */
export function SetUpstreamDialog({
  open,
  onOpenChange,
  branch,
  current,
  remoteBranches,
  onSet,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branch: string;
  /** The branch's upstream now; null = none. */
  current: string | null;
  /** `remote/branch` names to pick from. */
  remoteBranches: readonly string[];
  /** null = unset. */
  onSet: (upstream: string | null) => void;
}) {
  const guess =
    current ?? remoteBranches.find((r) => r.split('/').slice(1).join('/') === branch) ?? null;
  const [picked, setPicked] = useState<string | null>(guess);
  useEffect(() => {
    if (open) setPicked(guess);
    // `guess` is derived from the props; re-seed only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const canSet = picked != null && picked !== current;

  function done(upstream: string | null): void {
    onSet(upstream);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Set upstream</DialogTitle>
          <DialogDescription>
            Where <span className="font-mono text-foreground">{branch}</span> pushes and pulls.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
            Upstream branch
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Upstream branch"
                disabled={remoteBranches.length === 0}
                className="flex h-8 w-full items-center gap-2 rounded-md border border-border bg-input px-2.5 text-left outline-none transition-colors hover:border-border-strong disabled:opacity-50"
              >
                <Cloud className="size-3 shrink-0 text-foreground-muted" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                  {picked ?? 'Pick a remote branch'}
                </span>
                <ChevronDown className="size-3 shrink-0 text-foreground-muted" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="max-h-72 w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
            >
              {remoteBranches.map((r) => (
                <DropdownMenuItem
                  key={r}
                  onSelect={() => setPicked(r)}
                  className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))]"
                >
                  <span className="min-w-0 flex-1 truncate">{r}</span>
                  {picked === r && <Check className="size-3 text-primary" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
            {remoteBranches.length === 0
              ? 'No remote branches - fetch first, or push the branch to create one.'
              : `Currently: ${current ?? 'none - PUSH asks where to publish it'}.`}
          </span>
        </div>
        <DialogFooter className="sm:justify-between">
          {current ? (
            <Button variant="ghost" size="sm" onClick={() => done(null)}>
              Unset upstream
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={!canSet} onClick={() => done(picked)}>
              Set upstream
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
