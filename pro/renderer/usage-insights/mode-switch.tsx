import { cn } from '@renderer/lib/utils';
import { useInsightsEnabled } from '../builtin-tools/settings';
import { setInsightsMode, useInsightsMode, type OverviewMode } from './insights-store';

const MODES: { id: OverviewMode; label: string }[] = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'insights', label: 'Insights' },
];

/** The Overview header's Sessions | Insights switch. */
export function OverviewModeSwitch() {
  const { mode } = useInsightsMode();
  // Usage insights turned off: there is no second view to switch to.
  if (!useInsightsEnabled()) return null;
  return (
    <div
      role="tablist"
      aria-label="Overview view"
      className="flex shrink-0 items-center rounded-md border border-border bg-muted p-0.5"
    >
      {MODES.map((m) => (
        <button
          key={m.id}
          type="button"
          role="tab"
          aria-selected={mode === m.id}
          onClick={() => setInsightsMode({ mode: m.id })}
          className={cn(
            'rounded-[5px] px-2.5 py-0.5 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold transition-colors',
            mode === m.id
              ? 'bg-surface text-foreground shadow-sm'
              : 'text-foreground-muted hover:text-foreground',
          )}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}
