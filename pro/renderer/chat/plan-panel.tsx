import { useState } from 'react';
import { Check, ChevronRight, Circle, Loader2 } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import type { ChatPlanEntry } from '../../main/agent-chat/chat-state';

/** The agent's plan (its todo list), pinned above the composer. */
export function PlanPanel({ entries }: { entries: ChatPlanEntry[] }) {
  const [open, setOpen] = useState(true);
  const done = entries.filter((e) => e.status === 'completed').length;
  return (
    <div className="rounded-md border border-border bg-surface text-[length:calc(12px*var(--ui-font-scale,1))]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left font-medium text-foreground outline-none hover:bg-muted/60"
      >
        <ChevronRight className={cn('size-3 transition-transform', open && 'rotate-90')} />
        Plan
        <span className="font-normal text-foreground-muted">
          {done}/{entries.length}
        </span>
      </button>
      {open && (
        <ul className="flex flex-col gap-1 border-t border-border px-3 py-2">
          {entries.map((e, i) => (
            <li key={i} className="flex items-start gap-2">
              {e.status === 'completed' ? (
                <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
              ) : e.status === 'in_progress' ? (
                <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <Circle className="mt-0.5 size-3.5 shrink-0 text-foreground-subtle" />
              )}
              <span
                className={cn(
                  e.status === 'completed'
                    ? 'text-foreground-muted line-through'
                    : 'text-foreground',
                )}
              >
                {e.content}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
