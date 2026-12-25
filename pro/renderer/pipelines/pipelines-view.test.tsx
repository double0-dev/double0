import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PipelineStage,
  PipelineSummary,
  PipelinesSnapshot,
  StageJob,
} from './pipelines-context';
import { PipelinesProvider } from './pipelines-provider';
import { PipelinesView } from './pipelines-view';
import { PipelinesDockPanel } from './pipelines-dock-panel';
import { stubApi } from '@renderer/test-support';

/**
 * The Pipelines tool window on a GitHub project:
 * workflow runs in the shared table, job bubbles
 * with a steps popover, the failed-run re-run menu and the dock's workflow
 * filter. The GitLab table is the same component; its vocabulary is covered
 * by pipelines-view-model.test.ts.
 */

const ROOT = '/repo/web-dashboard';

const job = (id: string, name: string, patch: Partial<StageJob> = {}): StageJob => ({
  id,
  name,
  status: 'success',
  playable: false,
  retryable: true,
  cancelable: false,
  steps: [],
  webUrl: `https://github.com/acme/web-dashboard/actions/runs/1/job/${id}`,
  durationSec: 30,
  ...patch,
});
const stage = (j: StageJob): PipelineStage => ({ name: j.name, status: j.status, jobs: [j] });

const run = (patch: Partial<PipelineSummary>): PipelineSummary => ({
  id: '412001',
  number: '412',
  title: 'Add rate limiting to session API',
  webUrl: 'https://github.com/acme/web-dashboard/actions/runs/412001',
  ref: 'feat/rate-limiting',
  sourceKind: 'branch',
  mrNumber: null,
  sha: '4f2a91c2e51d20a4',
  status: 'success',
  createdAt: new Date().toISOString(),
  durationSec: 192,
  actor: { name: 'emmaw', avatarUrl: null },
  stages: [],
  retryable: true,
  canRetryFailed: false,
  cancelable: false,
  manualJobs: [],
  workflow: 'CI',
  ...patch,
});

const TEST_JOB = job('9001', 'test', {
  status: 'failed',
  durationSec: 102,
  steps: [
    { name: 'Checkout', status: 'success', durationSec: 2 },
    { name: 'Run pnpm test', status: 'failed', durationSec: 54 },
    { name: 'Upload coverage', status: 'skipped', durationSec: null },
  ],
});

const RUNS: PipelineSummary[] = [
  run({
    id: '407001',
    number: '407',
    title: 'Fix expired auth token handling',
    ref: 'fix-auth-tokens',
    status: 'failed',
    canRetryFailed: true,
    stages: [stage(job('9000', 'lint')), stage(TEST_JOB)],
  }),
  run({
    id: '410001',
    number: '410',
    title: 'Merge pull request #1238 from acme/feat/audit-log',
    workflow: 'Deploy',
    ref: 'main',
    status: 'blocked',
    retryable: false,
    cancelable: true,
    durationSec: null,
  }),
  run({
    id: '409001',
    number: '409',
    title: 'Version bump, update changelog',
    sourceKind: 'merge_request',
    mrNumber: '1241',
    ref: 'chore/version-bump',
    // A matrix: eight jobs fold into five bubbles and +3.
    stages: Array.from({ length: 8 }, (_, i) => stage(job(`80${i}`, `test (node ${16 + i})`))),
  }),
];

const snapshot: PipelinesSnapshot = {
  context: {
    provider: 'github',
    projectRef: 'acme/web-dashboard',
    webBase: 'https://github.com',
    available: true,
    reason: null,
  },
  pipelines: RUNS,
  hasNextPage: false,
  cursor: null,
  fetchedAt: new Date().toISOString(),
  live: 'polling',
  error: null,
};

let pipelinesApi: Record<string, ReturnType<typeof vi.fn>>;

async function renderGithub(): Promise<void> {
  pipelinesApi = {
    subscribe: vi.fn(async () => ({ ok: true })),
    unsubscribe: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => ({ snapshot })),
    refresh: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    retry: vi.fn(async () => ({ ok: true })),
    retryFailed: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(async () => ({ ok: true })),
    playJob: vi.fn(async () => ({ ok: true })),
    retryJob: vi.fn(async () => ({ ok: true })),
    cancelJob: vi.fn(async () => ({ ok: true })),
  };
  stubApi({ pipelines: pipelinesApi });
  render(
    <PipelinesProvider cwd={ROOT} active>
      <div data-testid="dock">
        <PipelinesDockPanel />
      </div>
      <div data-testid="table">
        <PipelinesView />
      </div>
    </PipelinesProvider>,
  );
  await screen.findByText('Fix expired auth token handling');
}

const table = (): ReturnType<typeof within> => within(screen.getByTestId('table'));
const dock = (): ReturnType<typeof within> => within(screen.getByTestId('dock'));
/** The table row holding a run's title. */
const rowOf = (title: string): HTMLElement =>
  table().getByText(title).closest('div.border-b') as HTMLElement;

describe('the Pipelines tool window on a GitHub project', () => {
  beforeEach(() => vi.clearAllMocks());

  it('speaks of workflow runs and jobs', async () => {
    await renderGithub();
    expect(table().getByText('WORKFLOW RUN')).toBeTruthy();
    expect(table().getByText('JOBS')).toBeTruthy();
    expect(table().getByText('Showing 3 runs')).toBeTruthy();
    expect(dock().getByText('Polling')).toBeTruthy();
  });

  it('shows each run’s workflow, event and pull request the way GitHub names them', async () => {
    await renderGithub();
    const pr = within(rowOf('Version bump, update changelog'));
    expect(pr.getByText('CI')).toBeTruthy();
    expect(pr.getByText('pull request')).toBeTruthy();
    expect(pr.getByText('#1241')).toBeTruthy();
    expect(within(rowOf('Fix expired auth token handling')).getByText('push')).toBeTruthy();
  });

  it('labels a run held for reviewers Waiting and offers cancel, not re-run', async () => {
    await renderGithub();
    const waiting = within(rowOf('Merge pull request #1238 from acme/feat/audit-log'));
    expect(waiting.getByText('Waiting')).toBeTruthy();
    expect(waiting.getByLabelText('Cancel run')).toBeTruthy();
    expect(waiting.queryByLabelText(/Re-run/)).toBeNull();
  });

  it('re-runs only the failed jobs of a failed run from its menu', async () => {
    await renderGithub();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(within(rowOf('Fix expired auth token handling')).getByLabelText('Re-run'));
    await user.click(await screen.findByText('Re-run failed jobs'));
    expect(pipelinesApi.retryFailed).toHaveBeenCalledWith(ROOT, '407001');
    expect(pipelinesApi.retry).not.toHaveBeenCalled();
  });

  it('re-runs a passed run whole with one click', async () => {
    await renderGithub();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(
      within(rowOf('Version bump, update changelog')).getByLabelText('Re-run all jobs'),
    );
    expect(pipelinesApi.retry).toHaveBeenCalledWith(ROOT, '409001');
  });

  it('opens a job’s steps from its bubble and re-runs that job', async () => {
    await renderGithub();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(
      within(rowOf('Fix expired auth token handling')).getByLabelText('Steps of job test'),
    );
    const popover = within(await screen.findByRole('menu'));
    expect(popover.getByText('Job: test')).toBeTruthy();
    expect(popover.getByText('Run pnpm test')).toBeTruthy();
    expect(popover.getByText('54s')).toBeTruthy();
    // A skipped step never ran - a dash, not 0s.
    expect(popover.getByText('-')).toBeTruthy();
    await user.click(popover.getByText('Re-run job'));
    expect(pipelinesApi.retryJob).toHaveBeenCalledWith(ROOT, '9001');
  });

  it('folds a matrix past five jobs into a +N pill listing every job', async () => {
    await renderGithub();
    const matrix = within(rowOf('Version bump, update changelog'));
    expect(matrix.getAllByLabelText(/^Steps of job/)).toHaveLength(5);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(matrix.getByText('+3'));
    const list = within(await screen.findByRole('menu'));
    expect(list.getByText('Jobs (8)')).toBeTruthy();
    expect(list.getByText('test (node 23)')).toBeTruthy();
  });

  it('filters the table by a workflow picked in the dock', async () => {
    await renderGithub();
    expect(dock().getByText('WORKFLOWS')).toBeTruthy();
    expect(dock().getByText('PULL REQUESTS')).toBeTruthy();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(dock().getByText('Deploy'));
    expect(table().getByText('Showing 1 run for Deploy')).toBeTruthy();
    expect(table().queryByText('Fix expired auth token handling')).toBeNull();
    // All runs clears it again.
    await user.click(dock().getByText('All runs'));
    expect(table().getByText('Showing 3 runs')).toBeTruthy();
  });
});
