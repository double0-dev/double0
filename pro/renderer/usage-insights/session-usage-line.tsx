import { Coins } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { useInsightsEnabled } from '../builtin-tools/settings';
import { useSessionCost } from './glance-store';
import { openInsights } from './insights-store';
import { outcomeText, useSessionOutcomes } from './outcomes-store';
import { formatUsd } from './insights-model';

const T11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/**
 * The session drawer's usage line: what
 * the session cost and what came out of it; a click opens Insights. Nothing
 * while neither is known.
 */
export function SessionUsageLine({ sessionId }: { sessionId: string }) {
  const on = useInsightsEnabled();
  const cost = useSessionCost(sessionId);
  // Off, nothing is asked of main (an empty list asks nothing).
  const outcomes = useSessionOutcomes(on ? [sessionId] : []);
  const done = outcomeText(outcomes[sessionId]);
  if (!on || (!cost && !done)) return null;
  return (
    <button
      type="button"
      data-testid="session-usage-line"
      onClick={openInsights}
      title="API-equivalent cost and what this session produced - open Insights"
      className={cn(
        'flex shrink-0 items-center gap-1.5 border-t border-border px-3 py-2 text-left text-foreground-muted transition-colors hover:bg-muted hover:text-foreground',
        T11,
      )}
    >
      <Coins aria-hidden className="size-3 shrink-0" />
      {cost && <span className="font-mono font-semibold">{formatUsd(cost.cost)}</span>}
      {cost && done && <span aria-hidden>·</span>}
      {done && <span className="min-w-0 truncate font-mono">{done}</span>}
    </button>
  );
}
