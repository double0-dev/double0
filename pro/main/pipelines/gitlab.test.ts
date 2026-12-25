import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listGitlabPipelines,
  normalizePipeline,
  runGitlabAction,
  type RawPipeline,
} from './gitlab';

const WEB_BASE = 'https://gitlab.com';

const FULL: RawPipeline = {
  id: 'gid://gitlab/Ci::Pipeline/2730682833',
  iid: '4821',
  path: '/acme/production-pipeline/-/pipelines/2730682833',
  sha: '2ee9090c1f2a91c24f2a91c24f2a91c24f2a91c2',
  status: 'MANUAL',
  source: 'push',
  ref: 'main',
  createdAt: '2026-08-05T10:00:00Z',
  duration: 57,
  retryable: true,
  cancelable: true,
  commit: { title: "Merge branch 'feat/audit-log'" },
  user: { name: 'Emma Wilson', avatarUrl: 'https://gitlab.com/avatar.png' },
  mergeRequest: null,
  stages: {
    nodes: [
      {
        name: 'build',
        status: 'success',
        jobs: {
          nodes: [
            {
              id: 'gid://gitlab/Ci::Build/8001',
              name: 'compile',
              status: 'SUCCESS',
              playable: false,
              retryable: true,
              cancelable: false,
              manualJob: false,
            },
          ],
        },
      },
      {
        name: 'deploy',
        status: 'manual',
        jobs: {
          nodes: [
            {
              id: 'gid://gitlab/Ci::Build/9001',
              name: 'deploy-prod',
              status: 'MANUAL',
              playable: true,
              retryable: false,
              cancelable: false,
              manualJob: true,
            },
            {
              id: 'gid://gitlab/Ci::Build/9002',
              name: 'old-manual',
              status: 'MANUAL',
              playable: false,
              retryable: false,
              cancelable: false,
              manualJob: true,
            },
          ],
        },
      },
    ],
  },
};

describe('normalizePipeline', () => {
  it('maps the full GraphQL shape onto the normalized summary', () => {
    const p = normalizePipeline(FULL, WEB_BASE);
    expect(p).not.toBeNull();
    expect(p!.id).toBe('gid://gitlab/Ci::Pipeline/2730682833');
    expect(p!.number).toBe('4821');
    expect(p!.webUrl).toBe('https://gitlab.com/acme/production-pipeline/-/pipelines/2730682833');
    expect(p!.title).toBe("Merge branch 'feat/audit-log'");
    expect(p!.ref).toBe('main');
    expect(p!.durationSec).toBe(57);
    expect(p!.actor).toEqual({ name: 'Emma Wilson', avatarUrl: 'https://gitlab.com/avatar.png' });
    expect(p!.retryable).toBe(true);
    expect(p!.cancelable).toBe(true);
  });

  // A merge request from another project runs that project's
  // code - its log never goes to an agent unattended.
  it('marks a merge request pipeline from another project, and one it cannot tell apart', () => {
    expect(normalizePipeline(FULL, WEB_BASE)!.fromFork).toBe(undefined);
    const mr = (m: Record<string, unknown>) =>
      normalizePipeline({ ...FULL, mergeRequest: { iid: '12', ...m } }, WEB_BASE)!.fromFork;
    expect(mr({ sourceProjectId: 7, targetProjectId: 7 })).toBe(undefined);
    expect(mr({ sourceProjectId: 9, targetProjectId: 7 })).toBe(true);
    expect(mr({})).toBe(true);
  });

  it('maps GitLab statuses onto the normalized set (MANUAL → blocked, CANCELING → canceled)', () => {
    expect(normalizePipeline({ ...FULL, status: 'MANUAL' }, WEB_BASE)!.status).toBe('blocked');
    expect(normalizePipeline({ ...FULL, status: 'CANCELING' }, WEB_BASE)!.status).toBe('canceled');
    expect(normalizePipeline({ ...FULL, status: 'SUCCESS' }, WEB_BASE)!.status).toBe('success');
    expect(normalizePipeline({ ...FULL, status: 'RUNNING' }, WEB_BASE)!.status).toBe('running');
    expect(normalizePipeline({ ...FULL, status: 'WAITING_FOR_RESOURCE' }, WEB_BASE)!.status).toBe(
      'pending',
    );
    // Unknown/future enum values degrade to pending rather than crashing.
    expect(normalizePipeline({ ...FULL, status: 'SOMETHING_NEW' }, WEB_BASE)!.status).toBe(
      'pending',
    );
  });

  it('normalizes stages (status mapping) with their jobs (statuses + action flags)', () => {
    const p = normalizePipeline(FULL, WEB_BASE)!;
    expect(p.stages).toEqual([
      {
        name: 'build',
        status: 'success',
        jobs: [
          {
            id: 'gid://gitlab/Ci::Build/8001',
            name: 'compile',
            status: 'success',
            playable: false,
            retryable: true,
            cancelable: false,
          },
        ],
      },
      {
        name: 'deploy',
        status: 'blocked',
        jobs: [
          {
            id: 'gid://gitlab/Ci::Build/9001',
            name: 'deploy-prod',
            status: 'blocked',
            playable: true,
            retryable: false,
            cancelable: false,
          },
          {
            id: 'gid://gitlab/Ci::Build/9002',
            name: 'old-manual',
            status: 'blocked',
            playable: false,
            retryable: false,
            cancelable: false,
          },
        ],
      },
    ]);
  });

  it('derives the row-level manual actions: manual AND currently playable jobs only', () => {
    const p = normalizePipeline(FULL, WEB_BASE)!;
    // compile is retryable-not-manual, old-manual is manual-not-playable -
    // only deploy-prod qualifies for the row's play menu.
    expect(p.manualJobs).toEqual([{ id: 'gid://gitlab/Ci::Build/9001', name: 'deploy-prod' }]);
  });

  it('classifies a merge-request pipeline by its MR, overriding the push source', () => {
    const p = normalizePipeline({ ...FULL, mergeRequest: { iid: '241' } }, WEB_BASE)!;
    expect(p.sourceKind).toBe('merge_request');
    expect(p.mrNumber).toBe('241');
  });

  it('maps schedule sources', () => {
    const p = normalizePipeline({ ...FULL, source: 'schedule' }, WEB_BASE)!;
    expect(p.sourceKind).toBe('schedule');
  });

  it('rejects a row without an id (and survives absent nested objects)', () => {
    expect(normalizePipeline({ ...FULL, id: undefined }, WEB_BASE)).toBeNull();
    const bare = normalizePipeline({ id: 'gid://x/1', iid: '2', status: 'SUCCESS' }, WEB_BASE)!;
    expect(bare.title).toBe('(no commit message)');
    expect(bare.actor).toBeNull();
    expect(bare.stages).toEqual([]);
    expect(bare.manualJobs).toEqual([]);
  });
});

// --- the wire: what a rejection carries ----------------------------------------

/**
 * GraphQL's 401 is the one failure the feed explains further (through the
 * integration), so it - and only it - must travel with its status.
 */
describe('GraphQL failures', () => {
  const respond = (status: number, body: unknown) =>
    vi.fn(async () => ({ status, ok: status >= 200 && status < 300, json: async () => body }));

  afterEach(() => vi.unstubAllGlobals());

  it('carries the status of a rejected token', async () => {
    vi.stubGlobal('fetch', respond(401, { errors: [{ message: 'Invalid token' }] }));
    await expect(
      listGitlabPipelines('glpat-x', 'acme/production-pipeline', WEB_BASE),
    ).resolves.toEqual({ error: 'GitLab rejected the token.', status: 401 });
  });

  it('carries it on mutations too', async () => {
    vi.stubGlobal('fetch', respond(401, null));
    await expect(
      runGitlabAction('glpat-x', 'retryPipeline', 'gid://gitlab/Ci::Pipeline/1'),
    ).resolves.toEqual({ error: 'GitLab rejected the token.', status: 401 });
  });

  it('reports any other failure without one', async () => {
    vi.stubGlobal('fetch', respond(500, null));
    const page = await listGitlabPipelines('glpat-x', 'acme/production-pipeline', WEB_BASE);
    expect(page.error).toBe('GitLab request failed (HTTP 500).');
    expect(page).not.toHaveProperty('status');
  });
});
