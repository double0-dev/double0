import { useState } from 'react';
import { Bot, ChevronRight, Hourglass, Radar, SquareTerminal } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { HoverScrollText } from '@renderer/components/hover-scroll-text';
import type { ChatBackgroundKind, ChatBackgroundTask } from '../../main/agent-chat/chat-state';
import { backgroundSummary } from './background-summary';

const KIND_ICON: Record<ChatBackgroundKind, typeof Bot> = {
  agent: Bot,
  shell: SquareTerminal,
  monitor: Radar,
  task: Hourglass,
};

const KIND_LABEL: Record<ChatBackgroundKind, string> = {
  agent: 'Agent',
  shell: 'Shell',
  monitor: 'Monitor',
  task: 'Task',
};

/**
 * What the agent runs in the background (a terminal chat's: background
 * agents, shells, monitors), pinned above the composer - the chat's copy of
 * the line the terminal shows under its prompt. One line, opened for the list.
 */
export function BackgroundPanel({
  tasks,
  idle,
}: {
  tasks: ChatBackgroundTask[];
  /** The turn is over: only background work is left. */
  idle: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      aria-label="Background work"
      className="chat-enter rounded-md border border-border bg-surface text-[length:calc(12px*var(--ui-font-scale,1))]"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-foreground-muted outline-none hover:bg-muted/60"
      >
        <ChevronRight className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 truncate">{backgroundSummary(tasks, idle)}</span>
      </button>
      {open && (
        <ul className="flex flex-col gap-1 border-t border-border px-3 py-2">
          {tasks.map((t) => {
            const Icon = KIND_ICON[t.kind];
            return (
              <li key={t.id} data-hover-scroll-root className="flex items-center gap-2">
                <Icon
                  aria-label={KIND_LABEL[t.kind]}
                  className="size-3.5 shrink-0 text-foreground-subtle"
                />
                <HoverScrollText title={t.title} className="min-w-0 flex-1 text-foreground">
                  {t.title}
                </HoverScrollText>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
