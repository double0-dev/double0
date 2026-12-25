/**
 * The workspace verbs' reads in main:
 * the caller's project's sessions as its sidebar lists them, and whether
 * a command text is one the user owns (`d0 tab new -- <cmd>` asks the user
 * first unless it is). Pure over the database handed in (a real PGlite in
 * the test).
 */
import { and, asc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { agentSessions, projects } from '@main/db/schema';
import { projectCommands } from '../../db/schema';
import type { D0Db } from './commands';

export type SessionListRow = {
  id: string;
  label: string;
  status: string;
  /** The folder its terminals run in (its own, its worktree, else the project's). */
  folder: string | null;
  /** Its project's host, null = this machine. */
  hostId: string | null;
  projectId: string;
};

/** At most this many sessions are listed. */
export const SESSIONS_LIST_MAX = 200;

/**
 * The sessions of `projectId`'s family as the sidebar lists them: the project
 * a host project is listed under (`linkedProjectId` - a link to a missing
 * project reads as none) and every project linked to it; archived ones left
 * out, in the sidebar's order. `hostId` (a relayed request) keeps only the
 * projects of that host: a host speaks for its own projects alone
 * - the laptop's sessions are not its to read.
 */
export async function listProjectSessions(
  db: D0Db,
  projectId: string,
  opts: { hostId?: string } = {},
): Promise<SessionListRow[]> {
  const [me] = await db
    .select({ id: projects.id, linkedProjectId: projects.linkedProjectId })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!me) return [];
  let listedId = me.id;
  if (me.linkedProjectId) {
    const [listed] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, me.linkedProjectId));
    if (listed) listedId = listed.id;
  }
  const family = await db
    .select({ id: projects.id, hostId: projects.hostId, path: projects.path })
    .from(projects)
    .where(or(eq(projects.id, listedId), eq(projects.linkedProjectId, listedId)));
  const kept = family.filter((p) => opts.hostId === undefined || p.hostId === opts.hostId);
  if (kept.length === 0) return [];
  const byId = new Map(kept.map((p) => [p.id, p]));
  const rows = await db
    .select({
      id: agentSessions.id,
      label: agentSessions.label,
      status: agentSessions.status,
      projectId: agentSessions.projectId,
      rootPath: agentSessions.rootPath,
      worktreePath: agentSessions.worktreePath,
    })
    .from(agentSessions)
    .where(
      and(
        inArray(
          agentSessions.projectId,
          kept.map((p) => p.id),
        ),
        ne(agentSessions.status, 'archived'),
      ),
    )
    .orderBy(asc(agentSessions.sortOrder), asc(agentSessions.createdAt))
    .limit(SESSIONS_LIST_MAX);
  return rows.map((r) => {
    const project = byId.get(r.projectId ?? '');
    return {
      id: r.id,
      label: r.label,
      status: r.status,
      folder: r.rootPath ?? r.worktreePath ?? project?.path ?? null,
      hostId: project?.hostId ?? null,
      projectId: r.projectId ?? '',
    };
  });
}

/**
 * Whether `command` is, exactly (surrounding space aside), a saved command of
 * the project the user owns: `d0 tab new -- <that>` runs nothing the user has
 * not already put there, so it does not ask.
 */
export async function isOwnedCommand(
  db: D0Db,
  projectId: string,
  command: string,
): Promise<boolean> {
  const want = command.trim();
  if (!want) return false;
  const rows = await db
    .select({ command: projectCommands.command })
    .from(projectCommands)
    .where(and(eq(projectCommands.projectId, projectId), isNull(projectCommands.addedBy)));
  return rows.some((r) => r.command.trim() === want);
}
