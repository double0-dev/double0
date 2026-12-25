import { describe, expect, it } from 'vitest';
import { stashBranch, stashRefName, stashToCommit } from './stash';
import type { GitStash } from '@renderer/lib/git/types';

const stash: GitStash = {
  index: 1,
  sha: 'aaa111',
  parents: ['p1', 'p2', 'p3'],
  author: 'Emma Wilson',
  email: 'emmaw@example.com',
  time: 1757400000,
  message: 'WIP on fix-auth-tokens: 9f3c2e1 fix(auth): tolerate clock skew',
};

describe('stashRefName', () => {
  it('names the entry the way git does', () => {
    expect(stashRefName(stash)).toBe('stash@{1}');
  });
});

describe('stashToCommit', () => {
  it('maps the stash onto the selected-commit shape, message as subject', () => {
    expect(stashToCommit(stash)).toEqual({
      sha: 'aaa111',
      parents: ['p1', 'p2', 'p3'],
      author: 'Emma Wilson',
      email: 'emmaw@example.com',
      time: 1757400000,
      refs: [],
      subject: 'WIP on fix-auth-tokens: 9f3c2e1 fix(auth): tolerate clock skew',
    });
  });
});

describe('stashBranch', () => {
  it('reads the branch out of the auto WIP message', () => {
    expect(stashBranch('WIP on fix-auth-tokens: 9f3c2e1 fix(auth): tolerate clock skew')).toBe(
      'fix-auth-tokens',
    );
  });

  it('reads the branch out of a `stash push -m` message', () => {
    expect(stashBranch('On dev: quick fix')).toBe('dev');
  });

  it('returns null for a fully custom message', () => {
    expect(stashBranch('just some words')).toBeNull();
  });
});
