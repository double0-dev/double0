import { useState } from 'react';
import { cn } from '@renderer/lib/utils';
import { setBudget, useBudgets, weekSpend } from './budgets';
import { useGlance } from './glance-store';
import { formatUsd, type Attribution } from './insights-model';

const T11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/** A budget is usually whole dollars: `$50`, not `$50.00` (the column is narrow). */
const formatBudget = (n: number): string =>
  Number.isInteger(n) ? `$${n.toLocaleString('en-US')}` : formatUsd(n);

/**
 * A project's weekly budget in Spend per project
 * (2026-12-02): this week's spend
 * against it (Monday on, API-equivalent), amber from 80 %, red past it; a
 * click edits it in place - Enter keeps, Escape cancels, empty removes it.
 */
export function BudgetCell({
  projectId,
  name,
  attribution,
}: {
  projectId: string;
  name: string;
  /** The view's own: the glance's may predate the projects loading. */
  attribution: Attribution;
}) {
  const budgets = useBudgets();
  const { glance } = useGlance();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const budget = budgets[projectId] ?? null;
  const spent = glance ? (weekSpend(glance, attribution)[projectId] ?? 0) : null;

  if (editing)
    return (
      <input
        autoFocus
        inputMode="decimal"
        aria-label={`Weekly budget for ${name} in US dollars`}
        placeholder="$ / week"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setEditing(false);
          } else if (e.key === 'Enter') {
            const n = Number(draft.replace(/[$,\s]/g, ''));
            setBudget(projectId, draft.trim() === '' || !(n > 0) ? null : n);
            setEditing(false);
          }
        }}
        className={cn(
          'w-full min-w-0 rounded-sm border border-primary bg-input px-1.5 py-0.5 text-right font-mono text-foreground outline-none',
          T11,
        )}
      />
    );

  const share = budget && spent != null ? spent / budget : null;
  return (
    <button
      type="button"
      data-testid="budget-cell"
      onClick={() => {
        setDraft(budget ? String(budget) : '');
        setEditing(true);
      }}
      title={
        budget
          ? `This week (since Monday): ${spent != null ? formatUsd(spent) : 'not read yet'} of a ${formatBudget(budget)} budget - click to change`
          : 'Set a weekly budget: double0 warns at 80% and 100%'
      }
      className={cn(
        'truncate rounded-sm px-1 text-right font-mono transition-colors hover:bg-muted',
        T11,
        share == null
          ? 'text-foreground-subtle opacity-60 hover:opacity-100'
          : share >= 1
            ? 'font-semibold text-destructive'
            : share >= 0.8
              ? 'font-semibold text-warning'
              : 'text-foreground-muted',
      )}
    >
      {budget
        ? `${spent != null ? formatUsd(spent) : '-'} / ${formatBudget(budget)}`
        : 'Set budget'}
    </button>
  );
}
