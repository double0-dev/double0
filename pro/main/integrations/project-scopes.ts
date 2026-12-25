/**
 * Pure helpers for scoping integrations to a project (Settings → Integrations,
 * PROJECTS table). Kept free of Electron/DB imports so it stays unit-testable -
 * the I/O side (reading projects from PGlite, resolving each one's origin
 * remote) lives in integrations.ts.
 *
 * Main enforces capabilities on paths, not project ids: every git spawn, avatar
 * lookup and pipelines feed knows a working directory. `matchProjectPath` turns
 * that directory back into the project it belongs to, using the project's own
 * folder plus every session worktree registered under it (worktrees usually sit
 * outside the project dir, so the project path alone would miss them).
 */

export type CapabilityTicks = { git: boolean; pipelines: boolean };

/** One known folder and the project it belongs to. */
export type ProjectPathEntry = { projectId: string; path: string };

import { isWithin, normalizePath } from '@main/path-within';

/**
 * The project owning `target` - the entry with the longest path that is
 * `target` itself or one of its ancestors. Null when nothing matches (a folder
 * outside every project, or an empty registry), which callers read as
 * "unscoped" and fall back to the account defaults.
 */
export function matchProjectPath(
  target: string | null | undefined,
  entries: ProjectPathEntry[],
): string | null {
  if (!target) return null;
  const dir = normalizePath(target);
  let best: ProjectPathEntry | null = null;
  for (const entry of entries) {
    if (!entry.path) continue;
    const base = normalizePath(entry.path);
    if (!isWithin(dir, base)) continue;
    if (!best || base.length > normalizePath(best.path).length) best = entry;
  }
  return best ? best.projectId : null;
}

/**
 * A project's effective ticks: its explicit overrides layered over the account
 * defaults (which are the legacy account-wide ticks for stores written before
 * scoping - an untouched project keeps whatever the account had).
 */
export function effectiveCapabilities(
  defaults: CapabilityTicks,
  override: Partial<CapabilityTicks> | undefined,
): CapabilityTicks {
  return {
    git: override?.git ?? defaults.git,
    pipelines: override?.pipelines ?? defaults.pipelines,
  };
}

/**
 * The display form of a remote for the settings table: host plus the namespace
 * above the repo (`gitlab.com/acme` for `acme/production-pipeline`), since the
 * repo's own name is already the row's project name. A repo with no namespace
 * shows the bare host.
 */
export function remoteLabel(host: string, repoPath: string): string {
  const namespace = repoPath.split('/').slice(0, -1).join('/');
  return namespace ? `${host}/${namespace}` : host;
}

/**
 * A folder-of-repos project (its own folder is no checkout, the stacks below it
 * are) keeps a tick per child repo. They live in the same per-project map as
 * the project's own ticks, under `<projectId>/<folder name>` - a key no project
 * id can collide with, and one the settings export already carries.
 */
export function repoScopeKey(projectId: string, repoName: string): string {
  return `${projectId}/${repoName}`;
}

/**
 * Which of a project's child repos holds `target` - the repo folder itself or
 * anything below it (session subfolders and the worktrees cut under the repo's
 * `.worktree/` alike). Null when the folder is in none of them.
 */
export function matchRepo(
  target: string | null | undefined,
  repos: { name: string; path: string }[],
): string | null {
  if (!target) return null;
  return repos.find((repo) => isWithin(target, repo.path))?.name ?? null;
}
