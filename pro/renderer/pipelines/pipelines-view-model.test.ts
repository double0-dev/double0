import { describe, expect, it } from 'vitest';
import type { PipelineSummary } from './pipelines-context';
import {
  dockEntries,
  filterPipelines,
  pipelinesVocabulary,
  refLabel,
  shortDuration,
  sourceBadge,
  splitBubbles,
  statusLabel,
} from './pipelines-view-model';

const row = (patch: Partial<PipelineSummary> = {}): PipelineSummary => ({
  id: '412001',
  number: '412',
  title: 'Add rate limiting to session API',
  webUrl: 'https://github.com/acme/web-dashboard/actions/runs/412001',
  ref: 'feat/rate-limiting',
  sourceKind: 'branch',
  mrNumber: null,
  sha: '4f2a91c2',
  status: 'success',
  createdAt: '2026-09-23T10:00:00Z',
  durationSec: 192,
  actor: null,
  stages: [],
  retryable: true,
  canRetryFailed: false,
  cancelable: false,
  manualJobs: [],
  workflow: 'CI',
  ...patch,
});

describe('statusLabel', () => {
  it('says Waiting for a held GitHub job and Blocked for a GitLab manual one', () => {
    // The same normalized status means different things on the two hosts.
    expect(statusLabel('blocked', 'github')).toBe('Waiting');
    expect(statusLabel('blocked', 'gitlab')).toBe('Blocked');
  });

  it('shares every other word', () => {
    expect(statusLabel('success', 'github')).toBe('Passed');
    expect(statusLabel('canceled', 'gitlab')).toBe('Canceled');
  });
});

describe('sourceBadge', () => {
  it.each([
    ['branch', 'push'],
    ['merge_request', 'pull request'],
    ['schedule', 'schedule'],
    ['manual', 'manual'],
    ['tag', 'release'],
    ['other', null],
  ] as const)('names a GitHub %s run %s', (kind, badge) => {
    expect(sourceBadge(row({ sourceKind: kind }), 'github')).toBe(badge);
  });

  it('keeps GitLab’s quieter badges - a push pipeline carries none', () => {
    expect(sourceBadge(row({ sourceKind: 'branch' }), 'gitlab')).toBeNull();
    expect(sourceBadge(row({ sourceKind: 'merge_request' }), 'gitlab')).toBe('merge request');
  });
});

describe('refLabel', () => {
  it('writes a pull request as #N and a merge request as !N', () => {
    const request = row({ sourceKind: 'merge_request', mrNumber: '1241' });
    expect(refLabel(request, 'github')).toBe('#1241');
    expect(refLabel(request, 'gitlab')).toBe('!1241');
  });

  it('shows the branch otherwise', () => {
    expect(refLabel(row(), 'github')).toBe('feat/rate-limiting');
  });
});

describe('pipelinesVocabulary', () => {
  it('speaks of runs and jobs on GitHub, pipelines and stages on GitLab', () => {
    expect(pipelinesVocabulary('github')).toMatchObject({
      noun: 'run',
      columnRun: 'WORKFLOW RUN',
      columnStages: 'JOBS',
      requestsSection: 'PULL REQUESTS',
    });
    expect(pipelinesVocabulary('gitlab')).toMatchObject({
      noun: 'pipeline',
      columnRun: 'PIPELINE',
      columnStages: 'STAGES',
      requestsSection: 'MERGE REQUESTS',
    });
  });
});

describe('filterPipelines', () => {
  const rows = [
    row({ id: '1', workflow: 'CI', ref: 'main' }),
    row({ id: '2', workflow: 'Deploy', ref: 'main' }),
    row({ id: '3', workflow: 'CI', ref: 'fix-auth-tokens' }),
  ];
  const ids = (list: PipelineSummary[]): string[] => list.map((p) => p.id);

  it('shows everything with no filter', () => {
    expect(ids(filterPipelines(rows, null, null))).toEqual(['1', '2', '3']);
  });

  it('applies a workflow and a ref together', () => {
    expect(ids(filterPipelines(rows, null, 'CI'))).toEqual(['1', '3']);
    expect(ids(filterPipelines(rows, 'main', 'CI'))).toEqual(['1']);
  });
});

describe('dockEntries', () => {
  const rows = [
    row({ id: '1', workflow: 'CI', status: 'running' }),
    row({ id: '2', workflow: 'Deploy', ref: 'main', status: 'blocked' }),
    row({ id: '3', workflow: 'CI', ref: 'main', status: 'failed' }),
    row({ id: '4', sourceKind: 'merge_request', mrNumber: '1241', ref: 'chore/bump' }),
  ];

  it('lists workflows, branches and pull requests with their newest row’s status', () => {
    const { workflows, branches, requests } = dockEntries(rows, 'github', '');
    expect(workflows).toEqual([
      { name: 'CI', status: 'running' },
      { name: 'Deploy', status: 'blocked' },
    ]);
    expect(branches.map((b) => [b.label, b.status])).toEqual([
      ['feat/rate-limiting', 'running'],
      ['main', 'blocked'],
    ]);
    expect(requests.map((r) => r.label)).toEqual(['#1241']);
  });

  it('has no workflows section on GitLab', () => {
    const { workflows, requests } = dockEntries(rows, 'gitlab', '');
    expect(workflows).toEqual([]);
    expect(requests.map((r) => r.label)).toEqual(['!1241']);
  });

  it('narrows every list by the typed query', () => {
    const { workflows, branches, requests } = dockEntries(rows, 'github', 'dep');
    expect(workflows.map((w) => w.name)).toEqual(['Deploy']);
    expect(branches).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe('splitBubbles', () => {
  const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

  it('folds a GitHub matrix past five jobs into +N', () => {
    expect(splitBubbles(eight, 'github')).toEqual({ shown: ['a', 'b', 'c', 'd', 'e'], hidden: 3 });
  });

  it('shows five or fewer as they are', () => {
    expect(splitBubbles(eight.slice(0, 5), 'github')).toEqual({
      shown: eight.slice(0, 5),
      hidden: 0,
    });
  });

  it('never folds GitLab stages', () => {
    expect(splitBubbles(eight, 'gitlab')).toEqual({ shown: eight, hidden: 0 });
  });
});

describe('shortDuration', () => {
  it.each([
    [null, '-'],
    [0, '0s'],
    [54, '54s'],
    [62, '1m 02s'],
    [3840, '1h 04m'],
  ])('%s → %s', (sec, text) => {
    expect(shortDuration(sec)).toBe(text);
  });
});
