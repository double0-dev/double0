import { Bot } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { AGENT_CARD_TITLE } from './agent-card';

/** The "added by an agent" mark. */
export function AgentCardMark({ className }: { className?: string }) {
  return (
    <span
      data-testid="task-agent-mark"
      title={AGENT_CARD_TITLE}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning/15 px-1 text-[length:calc(10px*var(--ui-font-scale,1))] font-medium text-warning',
        className,
      )}
    >
      <Bot className="size-3" />
      added by an agent
    </span>
  );
}
