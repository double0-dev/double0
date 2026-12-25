import { describe, expect, it } from 'vitest';
import type { GitCommit, GitStatus } from '@renderer/lib/git/types';
import {
  commitMenuActions,
  commitsLeaving,
  continueLabel,
  headAncestry,
  resetLeaving,
  stoppedLabel,
} from './history-actions';

const commit = (sha: string, parents: string[]): GitCommit => ({
  sha,
  parents,
  author: 'Emma Wilson',
  email: 'emmaw@example.com',
  time: 0,
  refs: [],
  subject: sha,
});

// main: a ← b ← m (merge of side) ← head ; side: a ← s1 ← s2 ; other: a ← o1
const LOG = [
  commit('head', ['m']),
  commit('o1', ['a']),
  commit('m', ['b', 's2']),
  commit('s2', ['s1']),
  commit('s1', ['a']),
  commit('b', ['a']),
  commit('a', []),
];

const STATUS: GitStatus = {
  repo: true,
  branch: 'main',
  detached: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  files: [],
  userName: null,
  userEmail: null,
  mergeMsg: null,
  operation: null,
};

const ctx = (over: Partial<Parameters<typeof commitMenuActions>[1]> = {}) => ({
  headSha: 'head',
  ancestry: headAncestry(LOG, 'head'),
  status: STATUS,
  busy: false,
  ...over,
});
const byId = (sha: string): GitCommit => LOG.find((c) => c.sha === sha) as GitCommit;

describe('headAncestry', () => {
  it('follows every parent of a merge, not just the first', () => {
    // s1/s2 only reach HEAD through the merge's second parent.
    expect([...headAncestry(LOG, 'head')].sort()).toEqual(['a', 'b', 'head', 'm', 's1', 's2']);
  });

  it('is empty without a HEAD, and stops at commits outside the window', () => {
    expect(headAncestry(LOG, null).size).toBe(0);
    expect([...headAncestry([commit('x', ['gone'])], 'x')]).toEqual(['x']);
  });
});

describe('commitMenuActions', () => {
  it('offers cherry-pick for a commit HEAD does not contain, never revert', () => {
    expect(commitMenuActions(byId('o1'), ctx())).toMatchObject({ cherryPick: true, revert: false });
  });

  it('offers revert for a commit HEAD contains - one merged in included - never cherry-pick', () => {
    for (const sha of ['b', 's1', 'head']) {
      expect(commitMenuActions(byId(sha), ctx())).toMatchObject({
        cherryPick: false,
        revert: true,
      });
    }
  });

  it('offers reset for any commit but HEAD, and only on a branch', () => {
    expect(commitMenuActions(byId('b'), ctx()).reset).toBe(true);
    expect(commitMenuActions(byId('o1'), ctx()).reset).toBe(true);
    expect(commitMenuActions(byId('head'), ctx()).reset).toBe(false);
    const detached = { ...STATUS, detached: true };
    expect(commitMenuActions(byId('b'), ctx({ status: detached })).reset).toBe(false);
  });

  it('blocks everything while an operation is paused or another action runs', () => {
    const picking = { ...STATUS, operation: 'cherry-pick' as const };
    expect(commitMenuActions(byId('o1'), ctx({ status: picking })).blocked).toBe(
      'Finish or abort the cherry-pick first',
    );
    expect(commitMenuActions(byId('o1'), ctx({ busy: true })).blocked).toBeTruthy();
    expect(commitMenuActions(byId('o1'), ctx()).blocked).toBeNull();
  });
});

describe('commitMenuActions when the loaded history lacks HEAD', () => {
  // A graph soloed on another branch: HEAD is not in the window, so the walk
  // knows nothing - git's answer decides, and nothing shows while it is out.
  const SOLO = [commit('o1', ['a']), commit('a', [])];
  const soloCtx = (contained: boolean | null) =>
    ctx({ ancestry: headAncestry(SOLO, 'head'), contained });

  it('asks git instead of reading every row as not contained', () => {
    expect(commitMenuActions(byId('a'), soloCtx(true))).toMatchObject({
      cherryPick: false,
      revert: true,
    });
    expect(commitMenuActions(byId('o1'), soloCtx(false))).toMatchObject({
      cherryPick: true,
      revert: false,
    });
  });

  it('offers neither while the answer is pending', () => {
    expect(commitMenuActions(byId('o1'), soloCtx(null))).toMatchObject({
      cherryPick: false,
      revert: false,
    });
  });
});

describe('commitsLeaving', () => {
  it('counts what HEAD has that the target does not', () => {
    // Reset to b drops head, m, s2, s1 (the merged side goes with the merge).
    expect(commitsLeaving(LOG, 'head', 'b')).toBe(4);
    expect(commitsLeaving(LOG, 'head', 'm')).toBe(1);
    expect(commitsLeaving(LOG, 'head', 'head')).toBe(0);
  });

  it('counts nothing for a target on another line of history it shares nothing past', () => {
    // o1 contains only a - everything else on main leaves.
    expect(commitsLeaving(LOG, 'head', 'o1')).toBe(5);
  });
});

describe('labels', () => {
  it('reads each paused operation in the commit panel and the banner', () => {
    expect(continueLabel('cherry-pick')).toBe('Continue cherry-pick');
    expect(continueLabel('revert')).toBe('Continue revert');
    expect(continueLabel('merge')).toBe('Commit merge');
    expect(continueLabel(null)).toBeNull();
    expect(stoppedLabel('revert')).toBe('Revert stopped');
    expect(stoppedLabel('merge')).toBeNull();
  });

  it('phrases the commits a reset takes off the branch', () => {
    expect(resetLeaving(1)).toBe(' 1 commit leaves it.');
    expect(resetLeaving(3)).toBe(' 3 commits leave it.');
    expect(resetLeaving(0)).toBe('');
    expect(resetLeaving(null)).toBe('');
  });
});
