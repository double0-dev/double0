import { describe, expect, it } from 'vitest';
import {
  mergeRequestRefs,
  newMergeRequestUrl,
  pipelineGlyph,
  providerWords,
  rowChip,
  unavailableMessage,
  type MergeRequest,
  type MergeRequestsContext,
} from './merge-requests-view';

const mr = (over: Partial<MergeRequest> = {}): MergeRequest => ({
  number: 241,
  title: 'fix(auth): tolerate clock skew',
  draft: false,
  url: 'https://gitlab.com/acme/production-pipeline/-/merge_requests/241',
  sourceBranch: 'fix-auth-tokens',
  targetBranch: 'main',
  fromFork: false,
  author: { login: 'emmaw', name: 'Emma Wilson' },
  createdAt: '2026-09-24T10:00:00Z',
  description: '',
  reviewers: [],
  approvals: { given: 0, required: null },
  review: null,
  pipeline: null,
  stats: null,
  ...over,
});

const CTX: MergeRequestsContext = {
  provider: 'gitlab',
  available: true,
  reason: null,
  login: 'emmaw',
  webBase: 'https://gitlab.com',
  projectRef: 'acme/production-pipeline',
  defaultBranch: 'main',
};

describe('row chip and pipeline glyph', () => {
  it('shows Draft first, then the review verdict, else nothing', () => {
    expect(rowChip(mr({ draft: true, review: 'approved' }))?.label).toBe('Draft');
    expect(rowChip(mr({ review: 'changes-requested' }))).toEqual({
      label: 'Changes requested',
      tone: 'destructive',
    });
    expect(rowChip(mr({ review: 'approved' }))?.tone).toBe('success');
    expect(rowChip(mr())).toBeNull();
  });

  it('maps every pipeline state to a glyph', () => {
    expect(pipelineGlyph('passed').icon).toBe('circle-check');
    expect(pipelineGlyph('failed').tone).toBe('destructive');
    expect(pipelineGlyph('running').icon).toBe('loader-circle');
  });
});

describe('provider words', () => {
  it('says merge request and ! on GitLab, pull request and # on GitHub', () => {
    expect(providerWords('gitlab')).toMatchObject({ section: 'MERGE REQUESTS', sigil: '!' });
    expect(providerWords('github')).toMatchObject({
      section: 'PULL REQUESTS',
      sigil: '#',
      openOn: 'Open on GitHub',
    });
  });
});

describe('newMergeRequestUrl', () => {
  it("opens GitLab's new merge request page for the branch against the default branch", () => {
    expect(newMergeRequestUrl(CTX, 'fix-auth-tokens')).toBe(
      'https://gitlab.com/acme/production-pipeline/-/merge_requests/new?' +
        'merge_request%5Bsource_branch%5D=fix-auth-tokens&merge_request%5Btarget_branch%5D=main',
    );
  });

  it("opens GitHub's compare page, escaping a foldered branch", () => {
    const gh = {
      ...CTX,
      provider: 'github' as const,
      webBase: 'https://github.com',
      projectRef: 'acme/web-dashboard',
    };
    expect(newMergeRequestUrl(gh, 'feat/rate-limiting')).toBe(
      'https://github.com/acme/web-dashboard/compare/main...feat%2Frate-limiting?expand=1',
    );
  });

  it('offers nothing for the default branch itself or an unknown host', () => {
    expect(newMergeRequestUrl(CTX, 'main')).toBeNull();
    expect(newMergeRequestUrl({ ...CTX, provider: null }, 'x')).toBeNull();
    expect(newMergeRequestUrl(null, 'x')).toBeNull();
  });
});

describe('unavailableMessage', () => {
  it('says where to connect, and nothing while rows can load', () => {
    expect(unavailableMessage({ ...CTX, available: false, reason: 'not-connected' })).toBe(
      'Connect GitLab in Settings › Integrations to list merge requests here.',
    );
    expect(unavailableMessage(CTX)).toBeNull();
  });

  /** An origin that is an ssh path on a server is there - just not a provider's. */
  it('tells no origin from an origin that is not GitHub / GitLab, and from an unread one', () => {
    const none = { ...CTX, provider: null, available: false };
    expect(unavailableMessage({ ...none, reason: 'no-remote' })).toBe(
      'This repository has no origin remote.',
    );
    expect(unavailableMessage({ ...none, reason: 'unsupported-remote' })).toBe(
      "This repository's origin is not a GitHub or GitLab repository.",
    );
    expect(unavailableMessage({ ...none, reason: 'unreadable' })).toMatch(/Could not read/);
  });
});

describe('mergeRequestRefs', () => {
  const refs = {
    branches: [{ name: 'main' }, { name: 'fix-auth-tokens' }, { name: 'local-only' }],
    remotes: [
      { name: 'upstream', branches: ['main'] },
      { name: 'origin', branches: ['main', 'fix-auth-tokens'] },
    ],
  };

  it("compares the remote's copies, origin first - not a local branch that may lag", () => {
    expect(mergeRequestRefs(mr(), refs)).toEqual({
      base: 'origin/main',
      head: 'origin/fix-auth-tokens',
    });
  });

  it('falls back to a local branch the remote does not list', () => {
    expect(mergeRequestRefs(mr({ sourceBranch: 'local-only' }), refs)).toEqual({
      base: 'origin/main',
      head: 'local-only',
    });
  });

  it('answers null for a branch this clone has not seen, and for a fork', () => {
    expect(mergeRequestRefs(mr({ sourceBranch: 'fix-worker-drain' }), refs)).toBeNull();
    expect(mergeRequestRefs(mr({ fromFork: true }), refs)).toBeNull();
    expect(mergeRequestRefs(mr(), null)).toBeNull();
  });
});
