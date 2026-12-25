import { describe, expect, it } from 'vitest';
import {
  buildAttribution,
  buildQuery,
  formatDelta,
  formatDuration,
  formatTokens,
  formatUsd,
  includedKeys,
  insightsProjects,
  medianTurn,
  projectRows,
  shortDate,
  shortPath,
  toolMix,
} from './insights-model';
import type { InsightsResult, KeyRow } from '../../main/usage-insights/schema';

const ACME = { id: 'acme', name: 'acme', path: '/work/acme', hostId: null, linkedProjectId: null };
const HOSTED = {
  id: 'acme-box',
  name: 'acme',
  path: '/srv/acme',
  hostId: 'h1',
  linkedProjectId: 'acme',
};
const PIPE = {
  id: 'pipe',
  name: 'production-pipeline',
  path: '/work/pipeline',
  hostId: null,
  linkedProjectId: null,
};

describe('buildAttribution', () => {
  it('roots every local project and every session with a folder of its own', () => {
    const a = buildAttribution(
      [ACME, HOSTED, PIPE],
      [
        { id: 's1', projectId: 'acme', worktreePath: '/work/acme/.worktree/login' },
        { id: 's2', projectId: 'acme', rootPath: '/work/acme/web' },
        // Two sessions share this root: neither owns it.
        { id: 's3', projectId: 'pipe', rootPath: '/work/pipeline/api' },
        { id: 's4', projectId: 'pipe', rootPath: '/work/pipeline/api' },
        // A host session is phase 2: no root, no key.
        { id: 's5', projectId: 'acme-box', worktreePath: '/srv/acme/.worktree/x' },
      ],
    );
    expect(a.roots).toEqual([
      { key: 'p:acme', path: '/work/acme' },
      { key: 'p:pipe', path: '/work/pipeline' },
      { key: 's:s1', path: '/work/acme/.worktree/login' },
      { key: 's:s2', path: '/work/acme/web' },
    ]);
    expect(a.projectOf.get('s:s3')).toBe('pipe');
    expect(a.sessionKeys.s5).toBeUndefined();
  });

  it('filters by project (its sessions too); a remote host includes nothing on this computer', () => {
    const a = buildAttribution(
      [ACME, PIPE],
      [{ id: 's1', projectId: 'acme', worktreePath: '/w/x' }],
    );
    expect(includedKeys(a, { projectId: null, hostId: null })).toBeNull();
    expect(includedKeys(a, { projectId: 'acme', hostId: null })?.sort()).toEqual([
      'p:acme',
      's:s1',
    ]);
    expect(includedKeys(a, { projectId: null, hostId: 'h1' })).toEqual([]);
    expect(buildQuery(a, { projectId: null, hostId: null }, '30d')).toMatchObject({
      period: '30d',
      include: null,
    });
  });
});

describe('insightsProjects', () => {
  it('lists every project in sidebar order, a linked host project under its own', () => {
    const at = new Date('2026-10-01');
    const list = insightsProjects([
      { ...PIPE, sortOrder: 0, createdAt: at },
      { ...HOSTED, sortOrder: 1, createdAt: at },
      { ...ACME, sortOrder: 2, createdAt: at },
    ]);
    expect(list.map((p) => p.id)).toEqual(['pipe', 'acme']);
  });
});

describe('projectRows', () => {
  it("folds a project's session rows into the project", () => {
    const a = buildAttribution([ACME], [{ id: 's1', projectId: 'acme', worktreePath: '/w/x' }]);
    const row = (key: string, cost: number): KeyRow => ({
      key,
      cost,
      tokens: 10,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      reportedCost: 0,
      unpricedTokens: 0,
      cacheSavings: 0,
      responses: 1,
      sessions: 1,
      prompts: 2,
      spark: [cost, 0],
    });
    const rows = projectRows({ byKey: [row('p:acme', 1), row('s:s1', 2)] } as InsightsResult, a);
    expect(rows).toEqual([
      expect.objectContaining({
        projectId: 'acme',
        cost: 3,
        tokens: 20,
        sessions: 2,
        prompts: 4,
        spark: [3, 0],
      }),
    ]);
  });
});

describe('words and numbers', () => {
  it('formats tokens, money, changes and durations', () => {
    expect([
      formatTokens(950),
      formatTokens(12_400),
      formatTokens(3_100_000),
      formatTokens(9_412_645_524),
    ]).toEqual(['950', '12.4K', '3.1M', '9.41B']);
    expect([formatUsd(0), formatUsd(0.004), formatUsd(12.3), formatUsd(3858.55)]).toEqual([
      '$0',
      '<$0.01',
      '$12.30',
      '$3,859',
    ]);
    expect(formatDelta(120, 100)).toBe('+20%');
    expect(formatDelta(5, 0)).toBeNull();
    expect([
      formatDuration(45_000),
      formatDuration(12 * 60_000),
      formatDuration(200 * 60_000),
      formatDuration(52 * 3_600_000),
    ]).toEqual(['45s', '12m', '3h 20m', '2d 4h']);
  });

  it('groups tools into what the agents did', () => {
    expect(toolMix({ Edit: 2, apply_patch: 1, Bash: 5, mcp__notion: 1, Read: 1, Odd: 1 })).toEqual([
      { category: 'command', count: 5 },
      { category: 'edit', count: 3 },
      { category: 'mcp', count: 1 },
      { category: 'read', count: 1 },
      { category: 'other', count: 1 },
    ]);
  });

  it('reads the median turn off the histogram as a range', () => {
    expect(medianTurn([0, 1, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0])).toBe('15s-30s');
    expect(medianTurn([])).toBeNull();
  });

  it('shows a file relative to its project folder', () => {
    expect(shortPath('/work/acme/src/app.ts', '/work/acme')).toBe('src/app.ts');
    expect(shortPath('/a/b/c/d/e.ts', null)).toBe('…/c/d/e.ts');
    // A session's worktree inside the project: the file from its own root.
    expect(shortPath('/work/acme/.worktree/login/src/app.ts', '/work/acme')).toBe('src/app.ts');
    expect(shortDate(new Date(2026, 10, 12).getTime())).toBe('12 Nov');
  });
});
