import { describe, expect, it } from 'vitest';
import { repoGitState, repoStateLabel, unpushedCount } from './repo-state';
import type { GitStatus } from '@renderer/lib/git/types';

function status(over: Partial<GitStatus> = {}): GitStatus {
  return {
    repo: true,
    branch: 'main',
    detached: false,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    files: [],
    userName: null,
    userEmail: null,
    mergeMsg: null,
    ...over,
  };
}

const file = (path: string) => ({
  path,
  index: 'M',
  worktree: ' ',
  untracked: false,
  conflicted: false,
});

describe('unpushedCount', () => {
  it('counts the commits the upstream does not have', () => {
    expect(unpushedCount(status({ ahead: 2 }))).toBe(2);
  });

  it('ignores a branch with no upstream - PUSH offers Publish there', () => {
    // Every commit of a never-pushed branch is "ahead" of nothing; counting
    // them would light the dot on every fresh branch forever.
    expect(unpushedCount(status({ upstream: null, ahead: 5 }))).toBe(0);
  });

  it('ignores a detached HEAD, which has no branch to push', () => {
    expect(unpushedCount(status({ detached: true, ahead: 3 }))).toBe(0);
  });

  it('is zero before the first status read', () => {
    expect(unpushedCount(null)).toBe(0);
    expect(unpushedCount(undefined)).toBe(0);
  });
});

describe('repoGitState', () => {
  it('keeps uncommitted files and unpushed commits apart', () => {
    // Committing moves work from files into unpushed; both must survive the
    // mapping so the rail can show the count and the dot together.
    expect(repoGitState(status({ files: [file('a.ts'), file('b.ts')], ahead: 1 }))).toEqual({
      files: 2,
      unpushed: 1,
    });
  });

  it('reads as clean without a status', () => {
    expect(repoGitState(null)).toEqual({ files: 0, unpushed: 0 });
  });
});

describe('repoStateLabel', () => {
  it('says nothing for a repo in sync', () => {
    expect(repoStateLabel({ files: 0, unpushed: 0 })).toBe('');
  });

  it('names files and commits, singular and plural, joined when both apply', () => {
    expect(repoStateLabel({ files: 1, unpushed: 0 })).toBe('1 changed file');
    expect(repoStateLabel({ files: 0, unpushed: 1 })).toBe('1 commit not pushed');
    expect(repoStateLabel({ files: 7, unpushed: 2 })).toBe(
      '7 changed files · 2 commits not pushed',
    );
  });
});
