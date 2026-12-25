import { Coins } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import { useInsightsEnabled } from '../builtin-tools/settings';
import { useGlance, useSessionCost } from './glance-store';
import { formatUsd } from './insights-model';
import { openInsights } from './insights-store';

const T10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';

/**
 * A session's API-equivalent cost on its sidebar row (`sessionRowItems`),
 * before its age. Nothing until the index knows the session, nothing under
 * a cent: one short label, never a second line.
 */
export function SessionCostItem({ sessionId }: { sessionId: string }) {
  const cost = useSessionCost(sessionId);
  const on = useInsightsEnabled();
  if (!on || !cost || cost.cost < 0.01) return null;
  return (
    <span
      data-testid="session-cost"
      title={`API-equivalent cost of this session: ${formatUsd(cost.cost)} in all, ${formatUsd(cost.today)} today`}
      className={cn('font-mono font-medium text-foreground-subtle', T10)}
    >
      {formatUsd(cost.cost)}
    </span>
  );
}

/** Today's spend on this computer, in the status bar; a click opens Insights. */
export function TodaySpendItem() {
  const { glance } = useGlance();
  const on = useInsightsEnabled();
  if (!on || !glance) return null;
  return (
    <button
      type="button"
      data-testid="today-spend"
      onClick={openInsights}
      title="API-equivalent cost of every agent on this computer today - open Insights"
      className="flex shrink-0 items-center gap-1 rounded-sm px-1 hover:text-foreground"
    >
      <Coins aria-hidden className="size-[11px]" />
      {formatUsd(glance.today.cost)} today
    </button>
  );
}
