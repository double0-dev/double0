import { describe, expect, it } from 'vitest';
import { weeklySummaryText } from './glance-alerts';
import { buildAttribution } from './insights-model';
import type { GlanceResult } from '../../main/usage-insights/schema';

const a = buildAttribution(
  [{ id: 'acme', name: 'acme', path: '/work/acme', hostId: null, linkedProjectId: null }],
  [{ id: 's1', projectId: 'acme', worktreePath: '/w/x' }],
);
const glance = (lastWeek: Partial<GlanceResult['lastWeek']>) =>
  ({
    lastWeek: {
      start: '2026-11-23',
      cost: 0,
      tokens: 0,
      topKey: null,
      topKeyCost: 0,
      topSessionKey: null,
      topSessionCost: 0,
      ...lastWeek,
    },
  }) as GlanceResult;
const names = {
  project: (id: string) => (id === 'acme' ? 'acme' : undefined),
  session: (id: string) => (id === 's1' ? 'Fix login redirect' : undefined),
};

describe('weeklySummaryText', () => {
  it('names the spend, the top project and the biggest session', () => {
    expect(
      weeklySummaryText(
        glance({
          cost: 120.5,
          tokens: 3_100_000,
          topKey: 's:s1',
          topKeyCost: 80,
          topSessionKey: 's:s1',
          topSessionCost: 40,
        }),
        a,
        names,
      ),
    ).toEqual({
      title: 'Last week in agent usage',
      body: '$120.50 API-equivalent, 3.1M tokens. Most on acme ($80.00). Biggest session: Fix login redirect ($40.00).',
    });
  });

  it('says nothing for a week with no usage', () => {
    expect(weeklySummaryText(glance({}), a, names)).toBeNull();
  });
});
