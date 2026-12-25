import { describe, expect, it } from 'vitest';
import {
  DIR_CAP,
  MAX_CHANGED_PATHS,
  POLL_FAST_MS,
  POLL_SLOW_MS,
  capChangedPaths,
  gitDirFolders,
  isIgnoredRel,
  modeOf,
  parseMaxUserWatches,
  pollDelayMs,
  treeStrategy,
  viewDiff,
  watchBudget,
} from './watch-plan';

describe('the watch budget', () => {
  it('leaves the kernel 20 % headroom, never passes the daemon cap, and counts what is held', () => {
    expect(watchBudget({ maxUserWatches: 8192, inUse: 0 })).toBe(6553);
    expect(watchBudget({ maxUserWatches: 8192, inUse: 6000 })).toBe(553);
    expect(watchBudget({ maxUserWatches: 8192, inUse: 9000 })).toBe(0);
    expect(watchBudget({ maxUserWatches: 10_000_000, inUse: 0 })).toBe(DIR_CAP);
    // Unreadable procfs: the kernel default.
    expect(watchBudget({ maxUserWatches: null, inUse: 0 })).toBe(6553);
  });

  it('reads max_user_watches from procfs text', () => {
    expect(parseMaxUserWatches('524288\n')).toBe(524288);
    expect(parseMaxUserWatches('')).toBeNull();
    expect(parseMaxUserWatches('nope')).toBeNull();
  });
});

describe('the strategy', () => {
  it('watches recursively on macOS, per folder on Linux - and polls past the budget', () => {
    expect(treeStrategy('darwin', 1_000_000, 10)).toBe('recursive');
    expect(treeStrategy('linux', 10, 10)).toBe('per-dir');
    // A repo with node_modules walked to one past the budget.
    expect(treeStrategy('linux', 11, 10)).toBe('poll');
    expect(modeOf('per-dir')).toBe('native');
    expect(modeOf('poll')).toBe('poll');
  });

  it('polls every 5 s while things change, every 60 s after two quiet minutes', () => {
    expect(pollDelayMs(0)).toBe(POLL_FAST_MS);
    expect(pollDelayMs(119_999)).toBe(POLL_FAST_MS);
    expect(pollDelayMs(120_000)).toBe(POLL_SLOW_MS);
  });
});

describe('what is reported', () => {
  it('ignores the hidden set and a repo own worktrees anywhere in the path', () => {
    expect(isIgnoredRel('src/a.ts')).toBe(false);
    expect(isIgnoredRel('')).toBe(false);
    expect(isIgnoredRel('node_modules/x/y.js')).toBe(true);
    expect(isIgnoredRel('packages/app/node_modules')).toBe(true);
    expect(isIgnoredRel('.worktree/fix-login/a.ts')).toBe(true);
    expect(isIgnoredRel('.git/index')).toBe(true);
    // A name that merely contains an ignored word is not ignored.
    expect(isIgnoredRel('docs/node_modules-guide.md')).toBe(false);
  });

  it('names at most MAX_CHANGED_PATHS paths, else asks for a re-read', () => {
    expect(capChangedPaths(['a', 'a', 'b'])).toEqual(['a', 'b']);
    const many = Array.from({ length: MAX_CHANGED_PATHS + 1 }, (_, i) => `f${i}`);
    expect(capChangedPaths(many)).toEqual(['*']);
  });

  it('diffs two folder views into the names that changed, appeared or went', () => {
    const before = new Map([
      ['a', 'f:1:1'],
      ['b', 'f:1:1'],
    ]);
    const after = new Map([
      ['a', 'f:2:5'],
      ['c', 'd:0:1'],
    ]);
    expect(viewDiff(before, after).sort()).toEqual(['a', 'b', 'c']);
    // The first view is a baseline.
    expect(viewDiff(undefined, after)).toEqual([]);
  });

  it('watches a git dir shallow: its files, refs one level, each remote', () => {
    expect(gitDirFolders(['origin', '../x', '.hidden'])).toEqual([
      '',
      'logs',
      'refs',
      'refs/heads',
      'refs/tags',
      'refs/remotes',
      'refs/remotes/origin',
    ]);
  });
});
