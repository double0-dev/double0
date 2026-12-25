/**
 * What the automations engine reads from the database:
 * a project's rules, the
 * sessions' statuses at start, and where a session runs. Rules are the
 * user's, written in Settings through the DB bridge; nothing here writes.
 * Pure over the database handed in (a real PGlite in the test).
 */
import { asc, eq, ne } from 'drizzle-orm';
import { agentSessions, projects } from '@main/db/schema';
import { projectAutomations } from '../../db/schema';
import type { RuleRow } from '../../automations/rules-model';
import type { D0Db } from './commands';

/** A project's rules in the editor's order. */
export async function rulesOfProject(db: D0Db, projectId: string): Promise<RuleRow[]> {
  return db
    .select({
      id: projectAutomations.id,
      projectId: projectAutomations.projectId,
      trigger: projectAutomations.trigger,
      action: projectAutomations.action,
      commandId: projectAutomations.commandId,
      minutes: projectAutomations.minutes,
      enabled: projectAutomations.enabled,
      sortOrder: projectAutomations.sortOrder,
    })
    .from(projectAutomations)
    .where(eq(projectAutomations.projectId, projectId))
    .orderBy(asc(projectAutomations.sortOrder), asc(projectAutomations.createdAt));
}

/** Whether any project has an enabled rule (the engine sleeps otherwise). */
export async function anyRuleEnabled(db: D0Db): Promise<boolean> {
  const rows = await db
    .select({ id: projectAutomations.id })
    .from(projectAutomations)
    .where(eq(projectAutomations.enabled, true))
    .limit(1);
  return rows.length > 0;
}

/** Every session that is not archived, with its status (the engine's baseline). */
export async function liveSessionStatuses(
  db: D0Db,
): Promise<{ id: string; projectId: string; status: string }[]> {
  const rows = await db
    .select({
      id: agentSessions.id,
      projectId: agentSessions.projectId,
      status: agentSessions.status,
    })
    .from(agentSessions)
    .where(ne(agentSessions.status, 'archived'));
  return rows.flatMap((r) => (r.projectId ? [{ ...r, projectId: r.projectId }] : []));
}

/** Where a session runs: its folder (root, else worktree, else the project's) and its host. */
export type SessionPlace = {
  id: string;
  projectId: string;
  label: string;
  status: string;
  folder: string;
  hostId: string | null;
};

const placeColumns = {
  id: agentSessions.id,
  projectId: agentSessions.projectId,
  label: agentSessions.label,
  status: agentSessions.status,
  rootPath: agentSessions.rootPath,
  worktreePath: agentSessions.worktreePath,
  projectPath: projects.path,
  hostId: projects.hostId,
};

type PlaceRow = {
  id: string;
  projectId: string | null;
  label: string;
  status: string;
  rootPath: string | null;
  worktreePath: string | null;
  projectPath: string | null;
  hostId: string | null;
};

const placeOf = (row: PlaceRow): SessionPlace | null => {
  const folder = row.rootPath ?? row.worktreePath ?? row.projectPath;
  if (!row.projectId || !folder) return null;
  return {
    id: row.id,
    projectId: row.projectId,
    label: row.label,
    status: row.status,
    folder,
    hostId: row.hostId ?? null,
  };
};

export async function sessionPlace(db: D0Db, sessionId: string): Promise<SessionPlace | null> {
  const [row] = await db
    .select(placeColumns)
    .from(agentSessions)
    .innerJoin(projects, eq(projects.id, agentSessions.projectId))
    .where(eq(agentSessions.id, sessionId));
  return row ? placeOf(row) : null;
}

/** The sessions, not archived, whose folder is `folder` (a CI feed's repository). */
export async function sessionsAtFolder(db: D0Db, folder: string): Promise<SessionPlace[]> {
  const rows = await db
    .select(placeColumns)
    .from(agentSessions)
    .innerJoin(projects, eq(projects.id, agentSessions.projectId))
    .where(ne(agentSessions.status, 'archived'));
  return rows.flatMap((r) => {
    const p = placeOf(r);
    return p && p.folder === folder ? [p] : [];
  });
}
