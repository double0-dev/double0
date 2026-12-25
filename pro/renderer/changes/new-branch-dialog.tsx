import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { normalizeBranchName } from '@renderer/lib/git/branch-name';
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

/**
 * Name a new branch - created from `from` (a graph commit or another branch)
 * or the current HEAD; optionally switch to it right away. Shared by the dock
 * panel's "New branch" button and the commit/branch context menus.
 */
export function NewBranchDialog({
  open,
  onOpenChange,
  onCreate,
  from,
  initialName,
  hint,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string, switchTo: boolean) => void;
  /** Start point; omitted = branch from HEAD. `label` renders mono (a short
   * sha or a ref name), `detail` is prose (a commit subject). */
  from?: { label: string; detail?: string } | null;
  /** Prefill (a task's `<key>-<title>` name) - editable like a typed one. */
  initialName?: string;
  /** A line under the field (why the name looks like it does). */
  hint?: string;
}) {
  const [name, setName] = useState(initialName ?? '');
  const [switchTo, setSwitchTo] = useState(true);
  // Lowercasing a keystroke changes the value, and React writing it back puts
  // the caret at the end - an uppercase letter typed mid-name sent every
  // following one to the end of the prefilled task name. Put it back.
  const inputRef = useRef<HTMLInputElement>(null);
  const caret = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!caret.current || !input) return;
    input.setSelectionRange(...caret.current);
    caret.current = null;
  }, [name]);
  useEffect(() => {
    if (open && initialName) setName(initialName);
  }, [open, initialName]);

  function close(next: boolean): void {
    if (!next) setName('');
    onOpenChange(next);
  }

  function submit(): void {
    // Lowercased again on the way out: the field normalises every keystroke, but
    // a paste-and-Enter with no change event must not slip an uppercase ref past.
    const trimmed = normalizeBranchName(name).trim();
    if (!trimmed) return;
    onCreate(trimmed, switchTo);
    close(false);
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>New branch</DialogTitle>
          <DialogDescription>
            {from ? (
              <>
                Created from <span className="font-mono text-foreground">{from.label}</span>
                {from.detail ? <> - “{from.detail}”</> : null}.
              </>
            ) : (
              'Created from the current HEAD.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <input
            ref={inputRef}
            value={name}
            onChange={(e) => {
              const { value, selectionStart, selectionEnd } = e.target;
              const next = normalizeBranchName(value);
              // Lowercasing can change the length (`İ`); keep the caret's
              // distance from the end then.
              const shift = next.length - value.length;
              if (next !== value && selectionStart != null && selectionEnd != null)
                caret.current = [selectionStart + shift, selectionEnd + shift];
              setName(next);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
            }}
            placeholder="feature/my-branch"
            spellCheck={false}
            autoFocus
            className="h-8 w-full rounded-md border border-border bg-input px-2.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          />
          {hint ? (
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {hint}
            </span>
          ) : null}
          <label className="flex cursor-pointer items-center gap-2.5">
            <Checkbox checked={switchTo} onCheckedChange={setSwitchTo} />
            <span className="text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground">
              Switch to it
            </span>
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!name.trim()} onClick={submit}>
            Create branch
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
