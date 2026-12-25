import { useState } from 'react';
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

const FIELD_CLASS =
  'h-8 w-full rounded-md border border-border bg-input px-2.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30';

export type StashOptions = { message?: string; includeUntracked: boolean; keepIndex: boolean };

/**
 * STASH asks before it stashes:
 * an optional message - empty keeps git's own `WIP on
 * <branch>` - Include untracked files (on, what STASH always did) and Keep
 * staged changes (`--keep-index`).
 */
export function StashDialog({
  open,
  onOpenChange,
  onStash,
  branch,
  changed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStash: (opts: StashOptions) => void;
  branch: string | null;
  /** Changed files in the working tree. */
  changed: number;
}) {
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [keepIndex, setKeepIndex] = useState(false);

  function close(next: boolean): void {
    if (!next) {
      setMessage('');
      setIncludeUntracked(true);
      setKeepIndex(false);
    }
    onOpenChange(next);
  }

  function submit(): void {
    const trimmed = message.trim();
    onStash({ message: trimmed || undefined, includeUntracked, keepIndex });
    close(false);
  }

  const files = `${changed} changed file${changed === 1 ? '' : 's'}`;
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Stash changes</DialogTitle>
          <DialogDescription>
            {files}
            {branch ? (
              <>
                {' '}
                on <span className="font-mono text-foreground">{branch}</span>
              </>
            ) : null}
            .
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
              Message
            </span>
            <input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit();
              }}
              placeholder={branch ? `WIP on ${branch}` : 'What these changes are'}
              spellCheck={false}
              autoFocus
              className={FIELD_CLASS}
            />
          </label>
          <label className="flex cursor-pointer items-center gap-2.5">
            <Checkbox
              checked={includeUntracked}
              onCheckedChange={(v) => setIncludeUntracked(v === true)}
            />
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
              Include untracked files
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5">
            <Checkbox checked={keepIndex} onCheckedChange={(v) => setKeepIndex(v === true)} />
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
              Keep staged changes
            </span>
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button size="sm" onClick={submit}>
            {`Stash ${files.replace(' changed', '')}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
