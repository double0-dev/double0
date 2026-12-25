import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession, Project } from '@renderer/lib/collections';
import { stubApi } from '@renderer/test-support';
import { BucketStore } from '../../main/usage-insights/buckets';
import { runQuery } from '../../main/usage-insights/query';
import { ZERO_USAGE, type InsightsQuery, type RespRec } from '../../main/usage-insights/schema';
import { InsightsView } from './insights-view';
import { setInsightsMode } from './insights-store';

const requestNewProject = vi.fn();
vi.mock('@renderer/lib/projects/new-project-request', () => ({
  requestNewProject: (...args: unknown[]) => requestNewProject(...args),
}));

/**
 * The Overview's Insights over a stubbed `window.api.insights` answering
 * with a REAL query result (main's own bucket store and query), so the view
 * is tested against the shape the worker sends.
 */
const OWNER = '00000000-0000-4000-8000-000000000000';
const ACME = {
  id: 'p-acme',
  name: 'acme',
  path: '/work/acme',
  color: null,
  hostId: null,
  linkedProjectId: null,
  sortOrder: 0,
  createdAt: new Date('2026-10-01'),
} as unknown as Project;
// A project with no session now and no usage in the period.
const QUIET = {
  ...(ACME as unknown as Record<string, unknown>),
  id: 'p-quiet',
  name: 'production-pipeline',
  path: '/work/production-pipeline',
  sortOrder: 1,
} as unknown as Project;
const LOGIN = {
  id: 's-login',
  label: 'Fix login redirect',
  projectId: 'p-acme',
  worktreePath: '/work/acme/.worktree/login',
  status: 'idle',
  agent: 'claude',
  ownerId: OWNER,
} as unknown as AgentSession;

let seq = 0;
const resp = (over: Partial<RespRec> = {}): RespRec => ({
  k: 'resp',
  agent: 'claude',
  t: Date.now() - 3_600_000,
  cwd: '/work/acme',
  session: 'claude-1',
  subagent: false,
  id: `r${seq++}`,
  model: 'claude-sonnet-5-5',
  usage: { ...ZERO_USAGE, input: 1_000_000, cacheRead: 2_000_000, output: 100_000 },
  tools: { Edit: 1, Bash: 3 },
  files: ['/work/acme/src/app.ts'],
  ...over,
});

function answer(query: InsightsQuery) {
  const store = new BucketStore();
  store.add(resp(), 'a');
  store.add(resp({ cwd: '/work/acme/.worktree/login', session: 'claude-2' }), 'a');
  store.add(resp({ cwd: '/work/side-project', session: 'claude-3' }), 'a');
  store.add(
    {
      agent: 'claude',
      t: Date.now() - 3_600_000,
      cwd: '/work/acme',
      session: 'claude-1',
      subagent: false,
      k: 'prompt',
    },
    'a',
  );
  return {
    result: runQuery({ buckets: store.buckets.values(), query, events: [], now: Date.now() }),
  };
}

function stubInsights(reply?: (q: InsightsQuery) => unknown) {
  const insights = {
    query: vi.fn(async (q: InsightsQuery) => (reply ? reply(q) : answer(q))),
    status: vi.fn(async () => ({
      state: 'idle',
      done: 0,
      total: 0,
      lastIndexed: 1,
      folders: [],
      error: null,
    })),
    refresh: vi.fn(async () => null),
    rebuild: vi.fn(async () => null),
    glance: vi.fn(async () => ({ glance: null })),
    outcomes: vi.fn(async () => ({ outcomes: {} })),
    clearRecorded: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
  };
  stubApi({ insights });
  return insights;
}

afterEach(async () => {
  cleanup();
  // The query answers through a promise: let it settle inside the test.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  setInsightsMode({ period: '7d' });
  requestNewProject.mockClear();
});

const view = (
  filter = { projectId: null as string | null, hostId: null as string | null },
  onOpen = vi.fn(),
) =>
  render(
    <InsightsView projects={[ACME]} sessions={[LOGIN]} filter={filter} onOpenSession={onOpen} />,
  );

describe('InsightsView', () => {
  // Usage outlives sessions: a project with none open must still be listed
  // (decided 2026-12-02 - such projects were missing).
  it('lists every project, one with no session and no usage after the ranked ones', async () => {
    stubInsights();
    render(
      <InsightsView
        projects={[ACME, QUIET]}
        sessions={[LOGIN]}
        filter={{ projectId: null, hostId: null }}
        onOpenSession={vi.fn()}
      />,
    );
    const projects = await screen.findByTestId('insights-projects');
    const idle = within(projects).getByTestId('insights-idle-project');
    expect(within(idle).getByText('production-pipeline')).toBeInTheDocument();
  });

  it('shows the totals, a project row and the period it covers', async () => {
    stubInsights();
    view();
    const totals = await screen.findByTestId('insights-totals');
    // Three responses on Sonnet 5.5: 3 x ($2 + $0.20 + $1).
    expect(within(totals).getByText('$9.60')).toBeInTheDocument();
    expect(screen.getByText('Last 7 days')).toBeInTheDocument();
    const projects = screen.getByTestId('insights-projects');
    expect(within(projects).getByText('acme')).toBeInTheDocument();
    expect(within(projects).getByText('$6.40')).toBeInTheDocument();
  });

  it('opens a double0 session from the top sessions list', async () => {
    stubInsights();
    const onOpen = vi.fn();
    view(undefined, onOpen);
    const top = await screen.findByTestId('insights-top-sessions');
    await userEvent.click(within(top).getByText('Fix login redirect'));
    expect(onOpen).toHaveBeenCalledWith(LOGIN);
  });

  it('lists folders in no project under Other, each one addable as a project', async () => {
    stubInsights();
    view();
    const other = await screen.findByTestId('insights-other');
    await userEvent.click(within(other).getByText(/Other folders/));
    await userEvent.click(within(other).getByText('Add as project'));
    expect(requestNewProject).toHaveBeenCalledWith(null, '/work/side-project');
  });

  it('sends the project filter, and leaves Other out under it', async () => {
    const insights = stubInsights();
    view({ projectId: 'p-acme', hostId: null });
    await screen.findByTestId('insights-totals');
    expect(insights.query.mock.calls[0][0].include?.sort()).toEqual(['p:p-acme', 's:s-login']);
    expect(screen.queryByTestId('insights-other')).toBeNull();
  });

  // The filter changes at once, its numbers a moment later: in between the
  // list must stay the old answer's, never the new project's row added to
  // the old rows (the row came and went - the jump, 2026-12-02).
  it('never mixes the new filter with the old answer while the new one loads', async () => {
    let release: (() => void) | null = null;
    const insights = stubInsights();
    const props = { projects: [ACME, QUIET], sessions: [LOGIN], onOpenSession: vi.fn() };
    const { rerender } = render(
      <InsightsView {...props} filter={{ projectId: 'p-acme', hostId: null }} />,
    );
    const list = await screen.findByTestId('insights-projects');
    expect(within(list).queryByText('production-pipeline')).toBeNull();
    insights.query.mockImplementationOnce(
      (q: InsightsQuery) => new Promise((resolve) => (release = () => resolve(answer(q)))),
    );
    rerender(<InsightsView {...props} filter={{ projectId: 'p-quiet', hostId: null }} />);
    await act(async () => {});
    expect(within(screen.getByTestId('insights-projects')).getByText('acme')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('insights-projects')).queryByText('production-pipeline'),
    ).toBeNull();
    await act(async () => release?.());
    expect(
      within(screen.getByTestId('insights-projects')).getByText('production-pipeline'),
    ).toBeInTheDocument();
    expect(within(screen.getByTestId('insights-projects')).queryByText('acme')).toBeNull();
  });

  it('says so when they cannot be read, instead of showing nothing', async () => {
    stubInsights(() => ({ error: 'The index is gone.' }));
    view();
    expect(await screen.findByText('Insights could not be read')).toBeInTheDocument();
  });

  it('asks again with the new period', async () => {
    const insights = stubInsights();
    view();
    await screen.findByTestId('insights-totals');
    act(() => setInsightsMode({ period: '30d' }));
    await screen.findByText('Last 30 days');
    expect(insights.query.mock.calls.at(-1)?.[0].period).toBe('30d');
  });
});
