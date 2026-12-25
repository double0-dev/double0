import type { AgentRequest } from '../../browser/agent-request';
import type { D0Caller } from '../d0-caller';
import type { NamespaceHandler } from '../d0-server';
import type { D0Response } from './commands';
import {
  buildAttribution,
  projectKey,
  type InsightsProject,
  type InsightsSession,
} from '../../usage-insights/attribution';
import type { GlanceResult, InsightsQuery } from '../../usage-insights/schema';

/**
 * `d0 usage` (2026-12-02): what this
 * session has cost so far - today and in all - and its project this week,
 * API-equivalent, from the same index Insights reads. Read only (tier 1): an
 * agent can keep to a budget or say what a task cost. Before the run's first
 * index pass it says so instead of answering zero.
 */
export type UsageDeps = {
  rows: () => Promise<{ projects: InsightsProject[]; sessions: InsightsSession[] }>;
  glance: (query: InsightsQuery) => Promise<GlanceResult | null>;
};

const ok = (out: string): D0Response => ({ code: 0, out });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

const usd = (n: number): string => (n === 0 ? '$0' : n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
const tokens = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}K`
        : String(n);

export async function usage<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  deps: UsageDeps,
): Promise<D0Response> {
  if (req.args.length > 0) return fail('d0 usage takes no arguments');
  const { projects, sessions } = await deps.rows();
  const a = buildAttribution(projects, sessions);
  const glance = await deps.glance({
    roots: a.roots,
    include: null,
    period: '7d',
    sessionKeys: a.sessionKeys,
  });
  if (!glance)
    return fail("double0 is still reading the agents' logs - try again in a few minutes", 1);
  const own = glance.sessions[caller.sessionId] ?? null;
  // The project's own key and its sessions' keys all count for it this week.
  const listed = a.projectOf.get(projectKey(caller.projectId)) ?? caller.projectId;
  const week = Object.entries(glance.week)
    .filter(([key]) => a.projectOf.get(key) === listed)
    .reduce((sum, [, cost]) => sum + cost, 0);
  if (req.flags.json === true)
    return ok(
      JSON.stringify(
        {
          session: own ? { cost: own.cost, today: own.today, tokens: own.tokens } : null,
          projectWeek: week,
          weekStart: glance.weekStart,
          currency: 'USD',
          basis: 'api-equivalent',
        },
        null,
        2,
      ),
    );
  return ok(
    [
      own
        ? `this session: ${usd(own.today)} today, ${usd(own.cost)} in all (${tokens(own.tokens)} tokens)`
        : 'this session: no usage recorded yet',
      `this project since Monday: ${usd(week)}`,
      'API-equivalent cost - what these tokens would cost on the API, not what a plan bills',
    ].join('\n'),
  );
}

export const usageHandler =
  <W>(deps: UsageDeps): NamespaceHandler<W> =>
  (caller, req) =>
    usage(caller, req, deps);
