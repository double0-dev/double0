import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import { getBuiltinTools } from '../builtin-tools/settings';
import { getProjectScope } from '@renderer/lib/workspace/project-scope';
import type { GlanceResult } from '../../main/usage-insights/schema';
import { signalInsightsNotice } from '../notifications/notifications';
import {
  budgetAlerts,
  getBudgets,
  readSaid,
  readSummarySaid,
  weekSpend,
  writeSaid,
  writeSummarySaid,
} from './budgets';
import { onGlance } from './glance-store';
import { buildAttribution, formatTokens, formatUsd, type Attribution } from './insights-model';

/**
 * The notices usage insights raise
 * (2026-12-02): a weekly budget at 80 % and 100 %, and on Monday last week's
 * summary. Checked on every glance; said once - the memory is in
 * localStorage, shared by every window, and written before the notice so a
 * second window does not say it again. A project window never says them
 * (the main window does).
 */
export function weeklySummaryText(
  glance: GlanceResult,
  a: Attribution,
  names: {
    project: (id: string) => string | undefined;
    session: (id: string) => string | undefined;
  },
): { title: string; body: string } | null {
  const w = glance.lastWeek;
  if (w.cost <= 0 && w.tokens <= 0) return null;
  const project = w.topKey ? names.project(a.projectOf.get(w.topKey) ?? '') : undefined;
  const sessionId = w.topSessionKey ? a.sessionOf.get(w.topSessionKey) : undefined;
  const session = sessionId ? names.session(sessionId) : undefined;
  const parts = [`${formatUsd(w.cost)} API-equivalent, ${formatTokens(w.tokens)} tokens.`];
  if (project) parts.push(`Most on ${project} (${formatUsd(w.topKeyCost)}).`);
  if (session) parts.push(`Biggest session: ${session} (${formatUsd(w.topSessionCost)}).`);
  return { title: 'Last week in agent usage', body: parts.join(' ') };
}

let started = false;

export function startGlanceAlerts(): void {
  if (started || typeof window === 'undefined' || getProjectScope()) return;
  started = true;
  onGlance(({ glance }) => {
    if (!glance || !getBuiltinTools().insights) return;
    // Built now, never the one the glance was asked with: that one may
    // predate the projects loading (every spend would read as Other).
    const attribution = buildAttribution(
      projectsCollection.toArray,
      agentSessionsCollection.toArray,
    );
    const projectName = (id: string) => projectsCollection.get(id)?.name;
    // Budgets.
    const said = readSaid();
    const alerts = budgetAlerts(
      weekSpend(glance, attribution),
      getBudgets(),
      glance.weekStart,
      said,
    );
    if (alerts.length) {
      for (const a of alerts) said.add(`${glance.weekStart}:${a.projectId}:${a.level}`);
      writeSaid(said, glance.lastWeek.start);
      for (const a of alerts) {
        const name = projectName(a.projectId) ?? 'A project';
        signalInsightsNotice(
          `insights:budget:${a.projectId}`,
          a.level === 100
            ? `${name} is over its weekly budget`
            : `${name} is at 80% of its weekly budget`,
          `${formatUsd(a.spent)} of ${formatUsd(a.budget)} this week (API-equivalent).`,
        );
      }
    }
    // The Monday summary, once a week.
    if (readSummarySaid() === glance.weekStart) return;
    writeSummarySaid(glance.weekStart);
    const text = weeklySummaryText(glance, attribution, {
      project: projectName,
      session: (id) => agentSessionsCollection.get(id)?.label,
    });
    if (text) signalInsightsNotice('insights:weekly', text.title, text.body);
  });
}
