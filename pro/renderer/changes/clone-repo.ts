import { createContext } from 'react';
import type { HostingProviderId, IntegrationStates } from '../integrations/state';
import { isWithin, parentFolder, trimSeparators } from '@renderer/lib/path-within';
import type { RepoGroup } from '../../main/hosting-repos/model';

export type { CloneProgress, HostedRepo, RepoGroup } from '../../main/hosting-repos/model';
export { cloneProgressText } from '../hosts/host-clone';
export { folderName } from '@renderer/lib/path-within';

/**
 * Clone a repository from a connected account:
 * the pure decisions behind the Changes empty state's button and the Clone
 * dialog - who gets a button, what it says, what the list shows for a search
 * and what happens once the clone lands.
 */

/**
 * What the workspace knows about the folder Changes reads, for the clone
 * button. Provided by the full workspace chrome only: a torn-off session
 * window can open neither Settings nor a new project, so it gets no button.
 */
export type CloneRepoTarget = {
  projectId: string;
  /** The project's own folder (the parent of its child repos). */
  projectFolder: string;
  /** The folder the view works in (a session's subfolder root, or the project folder). */
  folder: string;
  /** The session runs in a worktree - always a checkout; one that shows
   * "not a repository" is a worktree whose folder is gone. */
  worktree: boolean;
  /**
   * The project's host; null / absent =
   * this machine. The clone then runs ON the host - only
   * while remote sessions are on; main refuses a host it does not know.
   */
  hostId?: string | null;
};

export const CloneRepoContext = createContext<CloneRepoTarget | null>(null);

export type CloneEntry =
  { kind: 'clone'; providers: HostingProviderId[] } | { kind: 'connect' } | null;

/**
 * Whether a clone button shows, and which: Clone when an account is
 * connected, a way to Settings › Integrations when none is. The empty state
 * (`place: 'empty'`, the folder is no repo) also stays out where a clone has
 * no place there - a worktree (always a checkout; one reading "not a
 * repository" is a worktree whose folder is gone) or git itself failing (the
 * error banner explains). The dock header's `+` (`place: 'header'`) never
 * clones into the view's folder, so only a missing target hides it - or a
 * project on a remote host while remote sessions are off, for both places.
 */
export function cloneEntryFor(input: {
  target: CloneRepoTarget | null;
  /** The provider could not run git at all (its error banner explains). */
  gitError: boolean;
  states: IntegrationStates | null;
  place?: 'empty' | 'header';
  /** Clones onto a host are possible (`features.remoteSessions`). */
  remoteClones?: boolean;
}): CloneEntry {
  const { target, gitError, states, place = 'empty', remoteClones = false } = input;
  if (!target) return null;
  // A remote project with remote sessions off: no host to run the clone on
  // (main refuses it), and it must never run here at the host's path.
  if (target.hostId && !remoteClones) return null;
  if (place === 'empty' && (target.worktree || gitError)) return null;
  const providers = (['github', 'gitlab'] as const).filter((id) => states?.[id]?.connected);
  return providers.length ? { kind: 'clone', providers } : { kind: 'connect' };
}

/**
 * Where the dialog's folder field starts. Never inside a checkout: the folder
 * Changes reads while it is no repo; the project folder of a folder-of-repos
 * project (the clone joins its picker); otherwise the folder holding the
 * project - the project is a checkout itself, and a clone beside it becomes a
 * project of its own.
 */
export function defaultCloneFolder(input: {
  target: Pick<CloneRepoTarget, 'folder' | 'projectFolder'>;
  /** The folder Changes reads is a repo (or a worktree of one). */
  folderIsRepo: boolean;
  /** The project folder holds child repos. */
  hasChildRepos: boolean;
}): string {
  const { target, folderIsRepo, hasChildRepos } = input;
  if (!folderIsRepo) return target.folder;
  if (hasChildRepos) return target.projectFolder;
  return parentFolder(target.projectFolder);
}

/** Case-insensitive match on the repo's name, path and owner; empty groups fall away. */
export function filterRepoGroups(groups: RepoGroup[], query: string): RepoGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  return groups
    .map((g) => ({
      ...g,
      repos: g.repos.filter(
        (r) =>
          r.displayName.toLowerCase().includes(q) ||
          r.repoPath.toLowerCase().includes(q) ||
          (r.description ?? '').toLowerCase().includes(q),
      ),
    }))
    .filter((g) => g.repos.length > 0);
}

/**
 * What a finished clone does to the view:
 * - `refresh`: it landed in the folder Changes reads (or one above it) - that
 *   folder is inside a repo now.
 * - `child`: it landed right under the project folder - a child repo the
 *   Changes picker lists (child repos are found one level down only).
 * - `new-project`: anywhere else - it becomes a project of its own.
 */
export function cloneOutcome(
  clonedPath: string,
  target: Pick<CloneRepoTarget, 'folder' | 'projectFolder'>,
): 'refresh' | 'child' | 'new-project' {
  const path = trimSeparators(clonedPath);
  if (isWithin(target.folder, path)) return 'refresh';
  const parent = parentFolder(path);
  if (isWithin(parent, target.projectFolder) && isWithin(target.projectFolder, parent)) {
    return 'child';
  }
  return 'new-project';
}
