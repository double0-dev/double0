import type { InsightsRoot } from './schema';

/**
 * Which folders count for which project and session:
 * the worker attributes every bucket by them. Pure and shared - the
 * renderer's Insights and main's \`d0 usage\` build the same roots.
 */
export type LinkableRow = { id: string; hostId?: string | null; linkedProjectId?: string | null };

/** The project a row is listed under: the local project it is linked to, else itself. */
function listedOf(p: LinkableRow, projects: readonly LinkableRow[]): string {
  const parent = p.linkedProjectId;
  return parent && parent !== p.id && projects.some((x) => x.id === parent && !x.hostId)
    ? parent
    : p.id;
}

export type InsightsProject = LinkableRow & {
  name: string;
  path: string | null;
  color?: string | null;
};
export type InsightsSession = {
  id: string;
  projectId: string | null;
  worktreePath?: string | null;
  rootPath?: string | null;
};

export const projectKey = (id: string): string => `p:${id}`;
export const sessionKey = (id: string): string => `s:${id}`;

export type Attribution = {
  roots: InsightsRoot[];
  /** Root key → the listed project it counts under. */
  projectOf: Map<string, string>;
  /** Root key → the double0 session it is, when it is one. */
  sessionOf: Map<string, string>;
  sessionKeys: Record<string, string>;
};

/**
 * The folders usage is attributed to: every project on this computer (a
 * host's project is left out - its root can equal a local folder, and remote
 * hosts are phase 2), and every session with a folder of its own - a
 * worktree, or a root no other session of its project shares. A linked host
 * project folds into its listed project, as the Overview does.
 */
export function buildAttribution(
  projects: readonly InsightsProject[],
  sessions: readonly InsightsSession[],
): Attribution {
  const roots: InsightsRoot[] = [];
  const projectOf = new Map<string, string>();
  const sessionOf = new Map<string, string>();
  const sessionKeys: Record<string, string> = {};
  const byId = new Map(projects.map((p) => [p.id, p]));
  for (const p of projects) {
    if (p.hostId || !p.path) continue;
    const key = projectKey(p.id);
    roots.push({ key, path: p.path });
    projectOf.set(key, listedOf(p, projects));
  }
  const rootUse = new Map<string, number>();
  for (const s of sessions)
    if (s.rootPath) rootUse.set(s.rootPath, (rootUse.get(s.rootPath) ?? 0) + 1);
  for (const s of sessions) {
    const own = s.projectId ? byId.get(s.projectId) : undefined;
    if (!own || own.hostId) continue;
    const listed = listedOf(own, projects);
    const key = sessionKey(s.id);
    sessionKeys[s.id] = key;
    projectOf.set(key, listed);
    sessionOf.set(key, s.id);
    const folder =
      s.worktreePath ?? (s.rootPath && rootUse.get(s.rootPath) === 1 ? s.rootPath : null);
    if (folder && folder !== own.path) roots.push({ key, path: folder });
  }
  return { roots, projectOf, sessionOf, sessionKeys };
}
