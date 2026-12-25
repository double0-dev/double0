import { useEffect, useRef, useState } from 'react';
import { SquareTerminal } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import type { ChatScreenDialog } from '../../main/agent-chat/chat-state';
import { dialogKeyFor } from './screen-dialog-keys';

/**
 * A dialog the terminal's Claude shows that no hook reports - the folder's
 * trust, new MCP servers, a slash command's picker (`/model`, `/resume`,
 * `/mcp` - claude-screen.ts › parseScreenDialog). Shown as drawn, with what
 * main can press for it: its numbered choices and the keys its hint row
 * names. Main reads the screen again at every press and sends only a key the
 * dialog on screen takes, so a stale card can never type into the prompt.
 *
 * Keyboard: the card takes focus when it opens (`autoFocus`), and while it
 * has it the keys go to the dialog - arrows, Enter, Esc, Space, the choice
 * digits and the letters its hint names (`dialogKeyFor`). A click into the
 * message box gives the keys back to typing.
 */
export function ScreenDialogCard({
  dialog,
  who,
  className = '',
  onKey,
  onShowTerminal,
  autoFocus = false,
}: {
  dialog: ChatScreenDialog;
  /** The CLI's short name: "Claude". */
  who: string;
  className?: string;
  /** Press one of the dialog's keys; resolves to an error to show, or null. */
  onKey?: (keyId: string) => Promise<string | null>;
  onShowTerminal?: () => void;
  /** Take the keyboard when it opens (the chat is the focused tab). */
  autoFocus?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Presses go out one after another, in the order they were made: a quick
  // ↓↓↓ Enter must reach the picker as typed (main reads the screen at each).
  const chain = useRef<Promise<void>>(Promise.resolve());
  const press = (keyId: string): void => {
    if (!onKey) return;
    setError(null);
    chain.current = chain.current.then(() =>
      onKey(keyId).then(setError, () => setError('The key did not reach the terminal.')),
    );
  };
  const interactive = !!onKey;
  useEffect(() => {
    if (!autoFocus || !interactive) return;
    // Never out of a draft being typed: its keys stay the user's.
    const at = document.activeElement;
    if (at instanceof HTMLTextAreaElement && at.value.trim()) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [autoFocus, interactive]);
  // The arrows read as a pad; the named keys say what they do here.
  const arrows = dialog.keys.filter((k) => ['up', 'down', 'left', 'right'].includes(k.id));
  const named = dialog.keys.filter((k) => !arrows.includes(k));
  return (
    <div
      ref={rootRef}
      role="alertdialog"
      aria-label={`${who} is waiting in the terminal`}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={(e) => {
        if (!interactive) return;
        // A focused button keeps its own Enter / Space (it presses itself).
        if (e.target !== e.currentTarget && (e.key === 'Enter' || e.key === ' ')) return;
        const id = dialogKeyFor(e, dialog);
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        press(id);
      }}
      className={`${className} flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3.5 py-3 text-[length:calc(13px*var(--ui-font-scale,1))] outline-none focus-visible:border-warning focus-visible:ring-2 focus-visible:ring-warning/40 [&:focus]:border-warning`}
    >
      <div className="flex items-start gap-2">
        <SquareTerminal className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-foreground">{who} is waiting in the terminal</span>
          <span className="break-words text-foreground-muted">{dialog.title}</span>
        </div>
      </div>
      {dialog.lines.length > 0 && (
        <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded border border-border bg-background px-3 py-2 font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted">
          {dialog.lines.join('\n')}
        </pre>
      )}
      {onKey && dialog.choices.length > 0 && (
        <div className="flex flex-col gap-1" role="group" aria-label="Choices">
          {dialog.choices.map((c) => (
            <Button
              key={c.id}
              size="sm"
              variant={c.selected ? 'default' : 'outline'}
              className="h-auto justify-start whitespace-normal py-1.5 text-left"
              onClick={() => press(c.id)}
            >
              {c.label}
            </Button>
          ))}
        </div>
      )}
      {onKey && dialog.keys.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Keys">
          {arrows.map((k) => (
            <Button
              key={k.id}
              size="sm"
              variant="outline"
              aria-label={k.label}
              className="w-8 px-0 font-mono"
              onClick={() => press(k.id)}
            >
              {k.label.match(/\(([^)]+)\)$/)?.[1] ?? k.label}
            </Button>
          ))}
          {named.map((k) => (
            <Button key={k.id} size="sm" variant="outline" onClick={() => press(k.id)}>
              {k.label}
            </Button>
          ))}
        </div>
      )}
      {interactive && (
        <span className="text-foreground-subtle">
          Keys go to the dialog while this card has focus: ↑ ↓ Enter Esc
          {dialog.choices.length > 0 ? ', or the number of a choice' : ''}.
        </span>
      )}
      {error && <span className="text-destructive">{error}</span>}
      {onShowTerminal && (
        <div className="flex justify-end">
          <Button size="sm" variant={onKey ? 'ghost' : 'default'} onClick={onShowTerminal}>
            {onKey ? 'Show the terminal' : 'Answer in the terminal'}
          </Button>
        </div>
      )}
    </div>
  );
}
