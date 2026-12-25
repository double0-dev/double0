import type { ExecResult } from '@main/host-runtime';
import type { InsightsEvent } from './schema';

/**
 * What a session's work came to: commits and lines
 * since the commit its worktree started from, and the open merge / pull
 * request of its branch. The start is recorded when a new session first
 * shows (`base` event) - a session from before the feature has none and
 * reads "unknown". Git runs where the folder lives (`runtimeFor`), on demand,
 * never in the indexer.
 */
export type SessionOutcome = {
  commits: number | null;
  added: number | null;
  removed: number | null;
  branch: string | null;
  request: { number: number; url: string; draft: boolean } | null;
};

export type OutcomeDeps = {
  exec: (folder: string, args: string[]) => Promise<ExecResult>;
  /** Open requests of the repository a folder is in (null = unknown: not connected, offline). */
  requests: (
    folder: string,
  ) => Promise<{ number: number; url: string; draft: boolean; sourceBranch: string }[] | null>;
};

export type Base = { sha: string; branch: string | null };

/** The latest recorded start of every session. */
export function basesOf(events: readonly InsightsEvent[]): Map<string, Base> {
  const out = new Map<string, Base>();
  for (const ev of events)
    if (ev.e === 'base') out.set(ev.session, { sha: ev.sha, branch: ev.branch });
  return out;
}

const SHA = /^[0-9a-f]{7,64}$/i;

/** `git diff --shortstat` → lines added and removed (`3 files changed, 10 insertions(+), 2 deletions(-)`). */
export function parseShortstat(text: string): { added: number; removed: number } {
  const added = /(\d+) insertions?\(\+\)/.exec(text);
  const removed = /(\d+) deletions?\(-\)/.exec(text);
  return { added: added ? Number(added[1]) : 0, removed: removed ? Number(removed[1]) : 0 };
}

export async function sessionOutcome(
  folder: string,
  base: Base | undefined,
  deps: OutcomeDeps,
): Promise<SessionOutcome> {
  const none: SessionOutcome = {
    commits: null,
    added: null,
    removed: null,
    branch: null,
    request: null,
  };
  if (!base || !SHA.test(base.sha)) return none;
  const branchRun = await deps
    .exec(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])
    .catch(() => null);
  const branch = branchRun?.code === 0 ? branchRun.stdout.trim() || null : base.branch;
  const count = await deps
    .exec(folder, ['rev-list', '--count', `${base.sha}..HEAD`])
    .catch(() => null);
  // Against the start, worktree included: committed and uncommitted lines both count.
  const stat = await deps.exec(folder, ['diff', '--shortstat', base.sha]).catch(() => null);
  const lines = stat?.code === 0 ? parseShortstat(stat.stdout) : null;
  let request: SessionOutcome['request'] = null;
  if (branch && branch !== 'HEAD') {
    const open = await deps.requests(folder).catch(() => null);
    const mine = open?.find((r) => r.sourceBranch === branch);
    if (mine) request = { number: mine.number, url: mine.url, draft: mine.draft };
  }
  return {
    commits: count?.code === 0 ? Number(count.stdout.trim()) || 0 : null,
    added: lines?.added ?? null,
    removed: lines?.removed ?? null,
    branch: branch === 'HEAD' ? null : branch,
    request,
  };
}

/** The start to record for a new session's worktree: its HEAD and branch, or null. */
export async function baseOf(folder: string, exec: OutcomeDeps['exec']): Promise<Base | null> {
  const head = await exec(folder, ['rev-parse', 'HEAD']).catch(() => null);
  const sha = head?.code === 0 ? head.stdout.trim() : '';
  if (!SHA.test(sha)) return null;
  const name = await exec(folder, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
  const branch = name?.code === 0 ? name.stdout.trim() : '';
  return { sha, branch: branch && branch !== 'HEAD' ? branch : null };
}
