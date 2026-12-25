import { useState } from 'react';
import { validateTagName } from '@renderer/lib/git/tag-name';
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
import { cn } from '@renderer/lib/utils';
import { usePersistedState } from '@renderer/lib/use-persisted-state';

/** The last "Push to origin" choice - ticked until the user unticks it once. */
export const TAG_PUSH_KEY = 'double0-tag-push';

const FIELD_CLASS =
  'w-full rounded-md border bg-input px-2.5 text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:ring-2 focus-visible:ring-ring/30';

/**
 * Name a new tag on `at` (a graph commit or a dock branch tip) - the New
 * branch dialog's twin, plus the optional message that makes the tag
 * annotated. The name is checked as it is typed (`validateTagName`): an
 * invalid or already-used name shows why under the field and keeps Create
 * disabled, so git is only ever asked for a name it will accept.
 */
export function NewTagDialog({
  open,
  onOpenChange,
  onCreate,
  at,
  existing,
  pushRemote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `message` is null for a lightweight tag; `push` = send it to `pushRemote`
   * right after creating it. */
  onCreate: (name: string, message: string | null, push: boolean) => void;
  /** The remote the tick pushes to; null/omitted (no remote) hides the tick. */
  pushRemote?: string | null;
  /** What the tag will point at; omitted = HEAD. `label` renders mono (a
   * short sha or a ref name), `detail` is prose (a commit subject). */
  at?: { label: string; detail?: string } | null;
  /** The repo's current tags - an existing name is refused in the field. */
  existing: readonly string[];
}) {
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  // Ticked by default; the choice is remembered so someone who never wants
  // automatic pushes unticks it once.
  const [push, setPush] = usePersistedState<boolean>(
    TAG_PUSH_KEY,
    (raw) => raw !== 'false',
    (v) => String(v),
  );

  // Only a typed name is judged: the empty field shows the placeholder, not
  // an error, and Create simply stays disabled.
  const error = name.trim() ? validateTagName(name, existing) : null;
  const canCreate = name.trim() !== '' && error == null;

  function close(next: boolean): void {
    if (!next) {
      setName('');
      setMessage('');
    }
    onOpenChange(next);
  }

  function submit(): void {
    if (!canCreate) return;
    const trimmedMessage = message.trim();
    onCreate(name.trim(), trimmedMessage ? trimmedMessage : null, !!pushRemote && push);
    close(false);
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent showCloseButton={false} className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>New tag</DialogTitle>
          <DialogDescription>
            {at ? (
              <>
                Points at <span className="font-mono text-foreground">{at.label}</span>
                {at.detail ? <> - “{at.detail}”</> : null}.
              </>
            ) : (
              'Points at the current HEAD.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
              Tag name
            </span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submit();
              }}
              placeholder="v1.4.0"
              spellCheck={false}
              autoFocus
              aria-invalid={error != null}
              className={cn(
                FIELD_CLASS,
                'h-8 font-mono text-xs',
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
            ) : null}
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="flex items-baseline gap-1.5">
              <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
                Message
              </span>
              <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
                optional
              </span>
            </span>
            <textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="What this tag marks"
              spellCheck={false}
              rows={3}
              className={cn(
                FIELD_CLASS,
                'resize-none border-border py-1.5 text-[length:calc(12px*var(--ui-font-scale,1))] focus-visible:border-ring',
              )}
            />
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              With a message the tag is annotated: git records who tagged it and when. Leave it
              empty for a lightweight tag.
            </span>
          </label>
          {pushRemote ? (
            <label className="flex cursor-pointer items-center gap-2.5">
              <Checkbox checked={push} onCheckedChange={(v) => setPush(v === true)} />
              <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
                Push to {pushRemote}
              </span>
            </label>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canCreate} onClick={submit}>
            Create tag
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
