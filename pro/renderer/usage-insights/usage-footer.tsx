import { BarChart3, Trash2 } from 'lucide-react';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { cn } from '@renderer/lib/utils';
import { formatDuration } from './insights-model';
import {
  clearRecordedInsights,
  openInsights,
  rebuildInsights,
  useIndexStatus,
} from './insights-store';

const T11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/**
 * Usage insights' controls in the plan usage popover (decided
 * 2026-12-01): open the Overview on Insights, when
 * the logs were last read and which folders, rebuild the index, and clear
 * what double0 recorded (asked first - it cannot be rebuilt).
 */
export function InsightsFooter({ now, onDone }: { now: number; onDone: () => void }) {
  const status = useIndexStatus();
  const read =
    status?.state === 'indexing'
      ? 'Reading agent logs…'
      : status?.lastIndexed
        ? `Read ${formatDuration(Math.max(0, now - status.lastIndexed))} ago`
        : null;
  const open = (): void => {
    openInsights();
    onDone();
  };
  const clear = async (): Promise<void> => {
    const ok = await confirmDialog({
      title: 'Clear recorded history?',
      description:
        'Time waiting on you, response times and plan limit history start again from now. Token and cost figures stay - they come from the agents’ own logs.',
      confirmLabel: 'Clear',
      destructive: true,
      icon: Trash2,
    });
    if (ok) await clearRecordedInsights();
  };
  return (
    <div className={cn('flex shrink-0 items-center gap-2 border-t border-border px-3 py-2', T11)}>
      <button
        type="button"
        onClick={open}
        className="flex items-center gap-1.5 font-medium text-primary hover:underline"
      >
        <BarChart3 aria-hidden className="size-[12px]" />
        Open insights
      </button>
      <span className="flex-1" />
      {read && (
        <span className="truncate text-foreground-subtle" title={status?.folders.join('\n')}>
          {read}
        </span>
      )}
      <button
        type="button"
        onClick={rebuildInsights}
        title="Read every agent log again"
        className="text-foreground-subtle hover:text-foreground-muted"
      >
        Rebuild
      </button>
      <button
        type="button"
        onClick={() => void clear()}
        title="Clear the time and limit history double0 recorded"
        className="text-foreground-subtle hover:text-foreground-muted"
      >
        Clear history
      </button>
    </div>
  );
}
