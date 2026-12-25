import { Checkbox } from '@renderer/components/ui/checkbox';
import { cn } from '@renderer/lib/utils';
import type { WorktreeChoice } from './worktree';

/**
 * One of the "how does the session run" ticks in the task and Jira details
 * dialogs: the worktree tick, and
 * below it - only while the worktree is off - the new-branch tick.
 *
 * The consequence sits under the label, not beside it: a long branch name
 * beside the label would push the label into a wrap and still run off the row.
 */
export function GitOptionRow({
  label,
  checked,
  choice,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  choice: WorktreeChoice;
  onCheckedChange: (checked: boolean) => void;
}): React.JSX.Element {
  return (
    <label
      className={cn('flex flex-col gap-0.5', choice.disabled ? 'cursor-default' : 'cursor-pointer')}
    >
      <span className="flex items-center gap-2.5">
        <Checkbox
          checked={checked && !choice.disabled}
          disabled={choice.disabled}
          onCheckedChange={onCheckedChange}
          className={choice.disabled ? 'border-border bg-muted' : undefined}
        />
        <span
          className={cn(
            'text-[length:calc(13px*var(--ui-font-scale,1))]',
            choice.disabled ? 'text-foreground-subtle' : 'text-foreground',
          )}
        >
          {label}
        </span>
      </span>
      <span className="truncate pl-7 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
        {choice.hint}
      </span>
    </label>
  );
}
