import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import { stubApi } from '@renderer/test-support';
import type { GlanceResult } from '../../main/usage-insights/schema';
import { SessionCostItem, TodaySpendItem } from './glance-items';
import { resetGlanceForTest } from './glance-store';
import { getInsightsMode, setInsightsMode } from './insights-store';
import { OverviewModeSwitch } from './mode-switch';
import { updateBuiltinTools } from '../builtin-tools/settings';

const SESSION = '11111111-1111-4111-8111-111111111111';
const glance: GlanceResult = {
  sessions: { [SESSION]: { cost: 4.2, tokens: 10, today: 1 } },
  today: { cost: 12.3, tokens: 99 },
  week: {},
  weekStart: '2026-11-30',
  lastWeek: {
    start: '2026-11-23',
    cost: 0,
    tokens: 0,
    topKey: null,
    topKeyCost: 0,
    topSessionKey: null,
    topSessionCost: 0,
  },
};

function stub(status: { state: string; lastIndexed: number | null }) {
  const insights = {
    status: vi.fn(async () => ({ done: 0, total: 0, folders: [], error: null, ...status })),
    onChanged: vi.fn(() => () => {}),
    glance: vi.fn(async () => ({ glance })),
  };
  stubApi({ insights });
  vi.spyOn(projectsCollection, 'toArray', 'get').mockReturnValue([]);
  vi.spyOn(agentSessionsCollection, 'toArray', 'get').mockReturnValue([]);
  return insights;
}

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  resetGlanceForTest();
  setInsightsMode({ mode: 'sessions' });
  updateBuiltinTools({ insights: true });
});

describe('glance items', () => {
  it("shows a session's cost on its row and today's spend, once an index pass happened", async () => {
    stub({ state: 'idle', lastIndexed: 5 });
    render(
      <>
        <SessionCostItem sessionId={SESSION} />
        <TodaySpendItem />
      </>,
    );
    expect(await screen.findByTestId('session-cost')).toHaveTextContent('$4.20');
    expect(screen.getByTestId('today-spend')).toHaveTextContent('$12.30 today');
    await userEvent.click(screen.getByTestId('today-spend'));
    expect(getInsightsMode().mode).toBe('insights');
  });

  // A launch must not start the worker: before the first pass nothing asks.
  it('asks nothing and shows nothing before the first index pass', async () => {
    const insights = stub({ state: 'idle', lastIndexed: null });
    render(<SessionCostItem sessionId={SESSION} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(insights.glance).not.toHaveBeenCalled();
    expect(screen.queryByTestId('session-cost')).toBeNull();
  });

  it('hides every cost and the Insights view the moment usage insights are turned off', async () => {
    const insights = stub({ state: 'idle', lastIndexed: 5 });
    setInsightsMode({ mode: 'insights' });
    render(
      <>
        <SessionCostItem sessionId={SESSION} />
        <TodaySpendItem />
        <OverviewModeSwitch />
      </>,
    );
    expect(await screen.findByTestId('session-cost')).toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Overview view' })).toBeInTheDocument();
    act(() => updateBuiltinTools({ insights: false }));
    expect(screen.queryByTestId('session-cost')).toBeNull();
    expect(screen.queryByTestId('today-spend')).toBeNull();
    expect(screen.queryByRole('tablist', { name: 'Overview view' })).toBeNull();
    // Turned back on: asked again, shown again (the Overview's mode never moved).
    const asked = insights.glance.mock.calls.length;
    act(() => updateBuiltinTools({ insights: true }));
    expect(await screen.findByTestId('session-cost')).toBeInTheDocument();
    expect(insights.glance.mock.calls.length).toBeGreaterThan(asked);
  });
});
