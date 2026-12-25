/**
 * `d0 session`'s reads and its one write in main:
 * the `session_spawns` record
 * of which session an agent started with `d0 session new` and who asked -
 * what "no nesting", the live-children cap and the hourly cap are read from -
 * and a session's status as `d0 session wait` reports it. Pure over the
 * database handed in (a real PGlite in the test).
 */
import { and, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { agentSessions } from '@main/db/schema';
import { sessionSpawns } from '../../db/schema';
import type { D0Db } from './commands';

/** Whether `sessionId` was started through `d0 session new` (it may not start or prompt sessions). */
export async function isSpawned(db: D0Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessionSpawns.id })
    .from(sessionSpawns)
    .where(eq(sessionSpawns.id, sessionId));
  return !!row;
}

/** Whether `childId` is a session `parentId` started. */
export async function isChildOf(db: D0Db, childId: string, parentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessionSpawns.id })
    .from(sessionSpawns)
    .where(and(eq(sessionSpawns.id, childId), eq(sessionSpawns.parentSessionId, parentId)));
  return !!row;
}

/** The sessions `parentId` started that are not archived (the cap counts these). */
export async function liveChildren(db: D0Db, parentId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sessionSpawns)
    .innerJoin(agentSessions, eq(agentSessions.id, sessionSpawns.id))
    .where(and(eq(sessionSpawns.parentSessionId, parentId), ne(agentSessions.status, 'archived')));
  return Number(row?.n ?? 0);
}

/**
 * Sessions started through `d0` in `projectId` since `since` (the hourly
 * cap): the records themselves, so a child deleted meanwhile still counts.
 */
export async function spawnedSince(db: D0Db, projectId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sessionSpawns)
    .where(and(eq(sessionSpawns.projectId, projectId), gte(sessionSpawns.createdAt, since)));
  return Number(row?.n ?? 0);
}

/** Record that `parentId` starts `childId` - before its launch, under the id main chose. */
export async function recordSpawn(
  db: D0Db,
  spawn: { childId: string; parentId: string; projectId: string; now: Date },
): Promise<void> {
  await db
    .insert(sessionSpawns)
    .values({
      id: spawn.childId,
      parentSessionId: spawn.parentId,
      projectId: spawn.projectId,
      createdAt: spawn.now,
    })
    .onConflictDoNothing();
}

/**
 * Drop the records of sessions that are gone, once the hourly cap no longer
 * counts them (older than `before`). A live child's record is never touched.
 */
export async function pruneSpawns(db: D0Db, before: Date): Promise<number> {
  const gone = await db
    .select({ id: sessionSpawns.id })
    .from(sessionSpawns)
    .leftJoin(agentSessions, eq(agentSessions.id, sessionSpawns.id))
    .where(and(isNull(agentSessions.id), lt(sessionSpawns.createdAt, before)));
  if (gone.length === 0) return 0;
  await db.delete(sessionSpawns).where(
    inArray(
      sessionSpawns.id,
      gone.map((r) => r.id),
    ),
  );
  return gone.length;
}

export type SessionState = {
  id: string;
  label: string;
  status: string;
  projectId: string | null;
  worktreePath: string | null;
};

/** A session's row as `d0 session` reads it, or null when it is gone. */
export async function sessionState(db: D0Db, sessionId: string): Promise<SessionState | null> {
  const [row] = await db
    .select({
      id: agentSessions.id,
      label: agentSessions.label,
      status: agentSessions.status,
      projectId: agentSessions.projectId,
      worktreePath: agentSessions.worktreePath,
    })
    .from(agentSessions)
    .where(eq(agentSessions.id, sessionId));
  return row ?? null;
}

/**
 * A status as `d0 session` prints it, and whether a wait ends on it: idle,
 * finished and waiting on the user end it; working does not; an archived
 * session will not work again.
 */
export function waitWord(status: string): { word: string; settled: boolean } {
  switch (status) {
    case 'active':
      return { word: 'working', settled: false };
    case 'needs-input':
      return { word: 'waiting', settled: true };
    case 'idle':
      return { word: 'idle', settled: true };
    case 'finished':
      return { word: 'finished', settled: true };
    case 'archived':
      return { word: 'archived', settled: true };
    default:
      return { word: status, settled: false };
  }
}

/** Take back the record of a launch that definitely failed. */
export async function forgetSpawn(db: D0Db, childId: string): Promise<void> {
  await db.delete(sessionSpawns).where(eq(sessionSpawns.id, childId));
}
