import { describe, expect, it, vi } from 'vitest';
import { usage, type UsageDeps } from './usage';
import type { GlanceResult } from '../../usage-insights/schema';

const SESSION = '11111111-1111-4111-8111-111111111111';
const caller = {
  ptyId: `conversation:${SESSION}`,
  sessionId: SESSION,
  projectId: 'p-acme',
  hostId: null,
  cwd: '/work/acme/.worktree/login',
  windows: [],
};
const req = (flags: Record<string, boolean> = {}, args: string[] = []) => ({
  cmd: 'usage',
  args,
  flags,
});
const glance: GlanceResult = {
  sessions: { [SESSION]: { cost: 14.5, tokens: 4_200_000, today: 1.25 } },
  today: { cost: 3, tokens: 10 },
  week: { 'p:p-acme': 20, [`s:${SESSION}`]: 9.4, 'p:p-other': 99 },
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
const deps = (g: GlanceResult | null = glance): UsageDeps => ({
  rows: async () => ({
    projects: [
      { id: 'p-acme', name: 'acme', path: '/work/acme', hostId: null, linkedProjectId: null },
      {
        id: 'p-other',
        name: 'production-pipeline',
        path: '/work/pipeline',
        hostId: null,
        linkedProjectId: null,
      },
    ],
    sessions: [
      {
        id: SESSION,
        projectId: 'p-acme',
        worktreePath: '/work/acme/.worktree/login',
        rootPath: null,
      },
    ],
  }),
  glance: vi.fn(async () => g),
});

describe('d0 usage', () => {
  it("says this session's cost and its project's week - the project's sessions included, no other project", async () => {
    const r = await usage(caller, req(), deps());
    expect(r.code).toBe(0);
    expect(r.out).toContain('this session: $1.25 today, $14.50 in all (4.2M tokens)');
    expect(r.out).toContain('this project since Monday: $29.40');
    expect(r.out).toContain('API-equivalent');
  });

  it('answers JSON with the basis spelled out', async () => {
    const r = await usage(caller, req({ json: true }), deps());
    expect(JSON.parse(r.out!)).toMatchObject({
      session: { cost: 14.5 },
      projectWeek: 29.4,
      basis: 'api-equivalent',
    });
  });

  // Before the run's first index pass there is no answer yet: never "$0".
  it('says it is still reading instead of answering zero, and refuses arguments', async () => {
    expect(await usage(caller, req(), deps(null))).toMatchObject({
      code: 1,
      err: expect.stringContaining('still reading'),
    });
    expect(await usage(caller, req({}, ['x']), deps())).toMatchObject({ code: 1 });
  });

  it('says so when nothing is recorded for the session', async () => {
    const r = await usage(caller, req(), deps({ ...glance, sessions: {} }));
    expect(r.out).toContain('this session: no usage recorded yet');
  });
});
