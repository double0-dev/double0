import { describe, expect, it } from 'vitest';
import { consolidateRefs, remoteOnlyTagsBySha, tagOnRemote } from './refs';
import type { GitCommitRef } from '@renderer/lib/git/types';

const branch = (name: string, head = false): GitCommitRef => ({ name, type: 'branch', head });
const remote = (name: string): GitCommitRef => ({ name, type: 'remote', head: false });
const tag = (name: string): GitCommitRef => ({ name, type: 'tag', head: false });

describe('consolidateRefs', () => {
  it('merges a local branch with its remote counterpart into one chip', () => {
    const chips = consolidateRefs([branch('main', true), remote('origin/main')]);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({
      name: 'main',
      kind: 'branch',
      head: true,
      local: true,
      remote: true,
    });
    expect(chips[0].refs).toEqual(['main', 'origin/main']);
  });

  it('drops <remote>/HEAD pointers', () => {
    const chips = consolidateRefs([
      branch('main', true),
      remote('origin/main'),
      remote('origin/HEAD'),
    ]);
    expect(chips).toHaveLength(1);
    expect(chips[0].refs).toEqual(['main', 'origin/main']);
  });

  it('shows remote-only branches under their short name', () => {
    const chips = consolidateRefs([remote('origin/release/1.4')]);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({
      name: 'release/1.4',
      local: false,
      remote: true,
      head: false,
    });
    expect(chips[0].refs).toEqual(['origin/release/1.4']);
  });

  it('keeps a local-only branch un-flagged for remote', () => {
    const chips = consolidateRefs([branch('feature/git-graph')]);
    expect(chips[0]).toMatchObject({ name: 'feature/git-graph', local: true, remote: false });
  });

  it('merges the same branch across several remotes into one chip', () => {
    const chips = consolidateRefs([branch('dev'), remote('origin/dev'), remote('upstream/dev')]);
    expect(chips).toHaveLength(1);
    expect(chips[0].refs).toEqual(['dev', 'origin/dev', 'upstream/dev']);
  });

  it('orders head first, then branches, then tags', () => {
    const chips = consolidateRefs([
      tag('v2.3.0'),
      branch('dev'),
      branch('main', true),
      remote('origin/main'),
    ]);
    expect(chips.map((c) => c.name)).toEqual(['main', 'dev', 'v2.3.0']);
    expect(chips.map((c) => c.kind)).toEqual(['branch', 'branch', 'tag']);
  });

  it('keeps tags as separate chips with tag kind', () => {
    const chips = consolidateRefs([tag('v1.0'), tag('v1.0-rc1')]);
    expect(chips.map((c) => c.name)).toEqual(['v1.0', 'v1.0-rc1']);
    expect(chips.every((c) => c.kind === 'tag')).toBe(true);
  });
});

/**
 * Tag chips carry the same presence flags as branch chips: a decoration tag
 * exists locally; it is "pushed" when the remote's tag list has it; a tag the
 * remote has on this commit but the repo lacks renders remote-only (hollow).
 */
describe('tag presence', () => {
  it('marks a decoration tag local, and pushed only when the remote lists it', () => {
    const [local, pushed] = consolidateRefs([tag('v2.0.0'), tag('v1.4.0')], {
      remoteTags: new Set(['v1.4.0']),
    });
    expect(local).toMatchObject({ name: 'v2.0.0', kind: 'tag', local: true, remote: false });
    expect(pushed).toMatchObject({ name: 'v1.4.0', kind: 'tag', local: true, remote: true });
  });

  it('shows no cloud at all when the remote has not been asked', () => {
    expect(consolidateRefs([tag('v1.4.0')])[0]).toMatchObject({ local: true, remote: false });
  });

  it('adds the remote-only tags as hollow chips after the local ones', () => {
    const chips = consolidateRefs([tag('v1.4.0')], {
      remoteTags: new Set(['v1.4.0', 'v1.3.0']),
      remoteOnlyTags: ['v1.3.0', 'v1.4.0'],
    });
    expect(chips.map((c) => c.name)).toEqual(['v1.4.0', 'v1.3.0']);
    expect(chips[1]).toMatchObject({ kind: 'tag', local: false, remote: true });
    expect(chips[1].refs).toEqual(['tag: v1.3.0 (remote only)']);
  });
});

describe('remoteOnlyTagsBySha', () => {
  it('groups the tags the repo lacks by the commit they point at', () => {
    const bySha = remoteOnlyTagsBySha(
      [
        { name: 'v1.4.0', sha: 'aaa' },
        { name: 'v1.3.0', sha: 'bbb' },
        { name: 'v1.3.1', sha: 'bbb' },
      ],
      ['v1.4.0'],
    );
    expect([...bySha]).toEqual([['bbb', ['v1.3.0', 'v1.3.1']]]);
  });
});

describe('tagOnRemote', () => {
  it('is false while the remote is unknown, so Push stays offered', () => {
    expect(tagOnRemote(null, 'v1.0.0')).toBe(false);
    expect(tagOnRemote([{ name: 'v1.0.0', sha: 'aaa' }], 'v1.0.0')).toBe(true);
    expect(tagOnRemote([{ name: 'v1.0.0', sha: 'aaa' }], 'v2.0.0')).toBe(false);
  });
});
