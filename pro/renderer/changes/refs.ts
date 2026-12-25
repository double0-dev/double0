// Consolidation of one commit's ref decorations into display chips (design
// `f2sNTd`): a branch that exists locally AND on a remote is
// ONE chip carrying presence flags instead of `main` + `origin/main` pills,
// and `<remote>/HEAD` pointers are dropped as noise. Pure - tested in
// git-refs.test.ts.
import type { GitCommitRef, GitRemoteTag } from '@renderer/lib/git/types';

export type RefChipModel = {
  /** Stable render key. */
  key: string;
  /** Display name - remote branches lose their remote prefix. */
  name: string;
  kind: 'branch' | 'tag';
  /** The checked-out branch (accent chip). */
  head: boolean;
  /** Exists as a local branch. */
  local: boolean;
  /** Exists on at least one remote. */
  remote: boolean;
  /** The underlying decorations backing this chip (tooltip). */
  refs: string[];
};

/**
 * What is known about tags beyond the commit's own decorations: `remoteTags`
 * = names the remote holds (a decoration tag in it is "pushed"), and
 * `remoteOnlyTags` = tags the remote has on THIS commit that don't exist
 * locally yet (hollow chip until a fetch brings them in). Either may be
 * absent when the remote hasn't been asked or couldn't be reached - the
 * chip then shows no cloud rather than a wrong one.
 */
export type TagPresence = {
  remoteTags?: ReadonlySet<string>;
  remoteOnlyTags?: readonly string[];
};

/**
 * `HEAD -> main, origin/main, tag: v1.0` → `[main (head, local+remote),
 * v1.0 (tag)]`. Chip order: the checked-out branch first, then branches in
 * decoration order, then tags - decoration tags
 * first, then the remote-only ones.
 */
export function consolidateRefs(refs: GitCommitRef[], presence: TagPresence = {}): RefChipModel[] {
  const byName = new Map<string, RefChipModel>();
  const branches: RefChipModel[] = [];
  const tags: RefChipModel[] = [];
  const branchChip = (name: string): RefChipModel => {
    let chip = byName.get(name);
    if (!chip) {
      chip = {
        key: `branch:${name}`,
        name,
        kind: 'branch',
        head: false,
        local: false,
        remote: false,
        refs: [],
      };
      byName.set(name, chip);
      branches.push(chip);
    }
    return chip;
  };
  for (const r of refs) {
    if (r.type === 'tag') {
      tags.push({
        key: `tag:${r.name}`,
        name: r.name,
        kind: 'tag',
        head: false,
        local: true,
        remote: presence.remoteTags?.has(r.name) ?? false,
        refs: [`tag: ${r.name}`],
      });
    } else if (r.type === 'remote') {
      // `origin/feature/x` → `feature/x`; the remote name is always the first
      // segment (that's how the decoration was classified as remote).
      const short = r.name.slice(r.name.indexOf('/') + 1);
      if (short === 'HEAD') continue;
      const chip = branchChip(short);
      chip.remote = true;
      chip.refs.push(r.name);
    } else {
      const chip = branchChip(r.name);
      chip.local = true;
      chip.head ||= r.head;
      chip.refs.push(r.name);
    }
  }
  for (const name of presence.remoteOnlyTags ?? []) {
    if (tags.some((t) => t.name === name)) continue;
    tags.push({
      key: `tag:${name}`,
      name,
      kind: 'tag',
      head: false,
      local: false,
      remote: true,
      refs: [`tag: ${name} (remote only)`],
    });
  }
  const headIdx = branches.findIndex((c) => c.head);
  if (headIdx > 0) branches.unshift(...branches.splice(headIdx, 1));
  return [...branches, ...tags];
}

/**
 * Remote tags the repo does not have locally, keyed by the commit they point
 * at - the graph draws them as hollow chips on that row until a fetch brings
 * them in. Names the repo already has are dropped (they decorate the row as
 * ordinary, pushed tags).
 */
export function remoteOnlyTagsBySha(
  remoteTags: readonly GitRemoteTag[],
  localTags: Iterable<string>,
): Map<string, string[]> {
  const local = new Set(localTags);
  const bySha = new Map<string, string[]>();
  for (const t of remoteTags) {
    if (local.has(t.name)) continue;
    const list = bySha.get(t.sha) ?? [];
    list.push(t.name);
    bySha.set(t.sha, list);
  }
  return bySha;
}

/**
 * Whether `name` is on the remote as far as the last remote read knows. An
 * unread or unreachable remote (`null`) counts as not-on-remote: the pills
 * then show no cloud, and the menu keeps offering Push - pushing a tag the
 * remote already has is a harmless no-op, hiding it would strand a real one.
 */
export function tagOnRemote(remoteTags: readonly GitRemoteTag[] | null, name: string): boolean {
  return remoteTags?.some((t) => t.name === name) ?? false;
}
