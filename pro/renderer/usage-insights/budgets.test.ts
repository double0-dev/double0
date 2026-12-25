import { afterEach, describe, expect, it } from 'vitest';
import { budgetAlerts, decodeBudgets, getBudgets, setBudget, weekSpend } from './budgets';
import { buildAttribution } from './insights-model';
import type { GlanceResult } from '../../main/usage-insights/schema';

afterEach(() => {
  setBudget('acme', null);
  window.localStorage.clear();
});

describe('budgets', () => {
  it('keeps positive amounts only, and a cleared budget is gone', () => {
    expect(decodeBudgets({ a: 50, b: -1, c: 'x', d: Infinity })).toEqual({ a: 50 });
    setBudget('acme', 49.999);
    expect(getBudgets()).toEqual({ acme: 50 });
    setBudget('acme', null);
    expect(getBudgets()).toEqual({});
  });

  it('folds a week of per-key spend into projects, sessions included', () => {
    const a = buildAttribution(
      [{ id: 'acme', name: 'acme', path: '/work/acme', hostId: null, linkedProjectId: null }],
      [{ id: 's1', projectId: 'acme', worktreePath: '/w/x' }],
    );
    const g = { week: { 'p:acme': 10, 's:s1': 5, 'p:gone': 99 } } as unknown as GlanceResult;
    expect(weekSpend(g, a)).toEqual({ acme: 15 });
  });

  // Each threshold is said once a week; reaching 100 % straight away says 100 only.
  it('warns at 80% and 100%, once each per week', () => {
    const said = new Set<string>();
    expect(budgetAlerts({ acme: 41 }, { acme: 50 }, '2026-11-30', said)).toEqual([
      { projectId: 'acme', level: 80, spent: 41, budget: 50 },
    ]);
    said.add('2026-11-30:acme:80');
    expect(budgetAlerts({ acme: 45 }, { acme: 50 }, '2026-11-30', said)).toEqual([]);
    expect(budgetAlerts({ acme: 60 }, { acme: 50 }, '2026-11-30', said)).toEqual([
      { projectId: 'acme', level: 100, spent: 60, budget: 50 },
    ]);
    expect(budgetAlerts({ acme: 60 }, { acme: 50 }, '2026-12-07', said)[0].level).toBe(100);
    expect(budgetAlerts({ acme: 10 }, { acme: 50 }, '2026-11-30', new Set())).toEqual([]);
  });
});
