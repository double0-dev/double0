/**
 * How a remote host watches a folder.
 * Pure - the numbers and decisions; daemon/host-watch.ts does the
 * watching with node's `fs.watch`.
 *
 * - macOS (and Windows, never a host but cheap to keep right): one recursive
 *   watcher - `native`.
 * - Linux: inotify has no recursive mode, so a tree is one watcher PER
 *   DIRECTORY, walked from the root with the ignore set. A repo with
 *   `node_modules` is tens of thousands of directories, so the walk is
 *   capped: past `DIR_CAP` per daemon, or past 80 % of the account's
 *   `fs.inotify.max_user_watches` (other programs need watches too), or on an
 *   `ENOSPC` from the kernel, the watch degrades to POLLING the folders the
 *   explorer has open (`watchHint`) - `poll`.
 * - A git dir is never watched recursively: its own files (HEAD, index,
 *   packed-refs, ...), `refs/` one level down and `logs/`.
 */

/** Never walked or reported: the explorer's hidden set plus a repo's own worktrees. */
export const WATCH_IGNORED = new Set([
  '.git',
  'node_modules',
  '.svn',
  '.hg',
  '.DS_Store',
  '.worktree',
]);

/** Directory watchers one daemon keeps at most, whatever the kernel allows. */
export const DIR_CAP = 250_000;

/** The kernel's default when `/proc/sys/fs/inotify/max_user_watches` cannot be read. */
export const DEFAULT_MAX_USER_WATCHES = 8192;

/** Polling: every 5 s while things change, every 60 s after two quiet minutes. */
export const POLL_FAST_MS = 5_000;
export const POLL_SLOW_MS = 60_000;
export const POLL_QUIET_AFTER_MS = 120_000;

/** A change event names at most this many paths; past it, `['*']` (re-read what is open). */
export const MAX_CHANGED_PATHS = 500;

/** Change bursts are gathered for this long before one event goes out. */
export const CHANGE_DEBOUNCE_MS = 100;

export type WatchMode = 'native' | 'poll';
export type TreeStrategy = 'recursive' | 'per-dir' | 'poll';

/**
 * How many directory watchers a new tree may take: the smaller of the daemon
 * cap and 80 % of the kernel limit, minus what the daemon's other watches
 * hold already. Never negative.
 */
export function watchBudget(input: {
  maxUserWatches: number | null;
  inUse: number;
  cap?: number;
}): number {
  const kernel = Math.floor((input.maxUserWatches ?? DEFAULT_MAX_USER_WATCHES) * 0.8);
  return Math.max(0, Math.min(input.cap ?? DIR_CAP, kernel) - input.inUse);
}

/**
 * The strategy for a tree on `platform` once its directories were counted
 * (the walk stops counting one past the budget).
 */
export function treeStrategy(
  platform: NodeJS.Platform,
  dirCount: number,
  budget: number,
): TreeStrategy {
  if (platform === 'darwin' || platform === 'win32') return 'recursive';
  return dirCount <= budget ? 'per-dir' : 'poll';
}

export function modeOf(strategy: TreeStrategy): WatchMode {
  return strategy === 'poll' ? 'poll' : 'native';
}

/** The next poll's delay, from how long ago the last change was seen. */
export function pollDelayMs(sinceLastChangeMs: number): number {
  return sinceLastChangeMs < POLL_QUIET_AFTER_MS ? POLL_FAST_MS : POLL_SLOW_MS;
}

/** Whether a path relative to the watched root lies in an ignored folder (or is one). */
export function isIgnoredRel(rel: string): boolean {
  if (!rel) return false;
  return rel.split(/[\\/]/).some((segment) => WATCH_IGNORED.has(segment));
}

/** What one change event carries: the paths, or `['*']` past the cap. */
export function capChangedPaths(paths: Iterable<string>): string[] {
  const list = [...new Set(paths)];
  return list.length > MAX_CHANGED_PATHS ? ['*'] : list;
}

/**
 * The folders of a git dir worth watching (each non-recursive), relative to
 * it: the dir itself (HEAD, index, packed-refs, MERGE_HEAD ...), `logs`
 * (logs/HEAD), `refs` and its first level, and each remote's folder under
 * `refs/remotes` (`remotes` = the names found there).
 */
export function gitDirFolders(remotes: string[]): string[] {
  return [
    '',
    'logs',
    'refs',
    'refs/heads',
    'refs/tags',
    'refs/remotes',
    ...remotes
      .filter((r) => r && !r.includes('/') && !r.startsWith('.'))
      .map((r) => `refs/remotes/${r}`),
  ];
}

/**
 * One poll's view of a folder: name → a signature that changes when the
 * entry does (kind, size, mtime). Two views give the changed names.
 */
export type DirView = Map<string, string>;

export function viewDiff(before: DirView | undefined, after: DirView): string[] {
  if (!before) return [];
  const changed: string[] = [];
  for (const [name, sig] of after) if (before.get(name) !== sig) changed.push(name);
  for (const name of before.keys()) if (!after.has(name)) changed.push(name);
  return changed;
}

/** `fs.inotify.max_user_watches` from its procfs text, or null. */
export function parseMaxUserWatches(text: string | null): number | null {
  if (!text) return null;
  const n = Number.parseInt(text.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}
