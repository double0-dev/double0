import type { GitConflict } from '@renderer/lib/git/types';
import type { MergeResolution } from './merge3';

/** What the merge view holds for one unmerged file before Save. */
export type MergeProgress = {
  resolutions: ReadonlyMap<number, MergeResolution>;
  /** The conflict the navigator is on. */
  current: number;
  /** Where the panes were scrolled to. */
  scrollTop: number;
};

type Entry = MergeProgress & { base: string | null; ours: string | null; theirs: string | null };

/**
 * The merge view's unsaved picks per file (`<repo> <path>`). The view unmounts
 * whenever the Changes tool closes - another rail tab, say - and the picks went
 * with it. A pick names a chunk by its index in the three-way merge of the
 * file's index stages, so it is handed back only for the very stages it was
 * made on: a conflict re-created with other content starts clean.
 */
const memory = new Map<string, Entry>();

/** Files remembered at most - the least recently touched is forgotten first. */
const CAP = 50;

export function mergeProgressKey(cwd: string | null, path: string): string {
  return `${cwd ?? ''} ${path}`;
}

export function recallMergeProgress(key: string, conflict: GitConflict): MergeProgress | null {
  const entry = memory.get(key);
  if (!entry) return null;
  if (
    entry.base !== conflict.base ||
    entry.ours !== conflict.ours ||
    entry.theirs !== conflict.theirs
  ) {
    memory.delete(key);
    return null;
  }
  return { resolutions: entry.resolutions, current: entry.current, scrollTop: entry.scrollTop };
}

export function rememberMergeProgress(
  key: string,
  conflict: GitConflict,
  progress: MergeProgress,
): void {
  memory.delete(key);
  memory.set(key, {
    ...progress,
    base: conflict.base,
    ours: conflict.ours,
    theirs: conflict.theirs,
  });
  if (memory.size > CAP) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
}

/** Saved, aborted or reset: nothing to come back to. */
export function forgetMergeProgress(key: string): void {
  memory.delete(key);
}

/** Test seam: forget every file. */
export function resetMergeProgressMemory(): void {
  memory.clear();
}
