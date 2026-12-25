/**
 * The database side of chat sessions: what a chat session launches and where
 * (read from its row - the renderer never names the command), and the status
 * writes main makes for it, through the same update + broadcast path the
 * crash-recovery sweep uses.
 */
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { getDb } from '../../../src/main/db/client';
import { broadcastDbChange } from '../../../src/main/db/ipc';
import { agentSessions, projects } from '../../../src/main/db/schema';
import type { ChatStatus } from './acp-chat';
import { ACP_RUNTIME } from './agents';
import type { ChatSessionInfo } from './chat-ipc';
import type { ChatBackend } from './chat-backend';
import { awayChanges, type AwayChange } from './chat-away';

export async function loadChatSession(sessionId: string): Promise<ChatSessionInfo | null> {
  const db = await getDb();
  const rows = await db
    .select({
      runtime: agentSessions.runtime,
      startCommand: agentSessions.startCommand,
      rootPath: agentSessions.rootPath,
      worktreePath: agentSessions.worktreePath,
      projectPath: projects.path,
    })
    .from(agentSessions)
    .leftJoin(projects, eq(projects.id, agentSessions.projectId))
    .where(eq(agentSessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  if (!row || row.runtime !== ACP_RUNTIME || !row.startCommand?.trim()) return null;
  // Same precedence as the terminal's cwd: the session's own folder, then its
  // worktree, then the project.
  const cwd = row.rootPath ?? row.worktreePath ?? row.projectPath;
  if (!cwd) return null;
  return { command: row.startCommand.trim(), cwd };
}

/**
 * Startup (after the terminal sweep, which knows only terminals): every chat
 * session's row is brought in line with what its agent did while the app was
 * closed (`awayChanges`) - a turn that ended gets the unseen `finished` mark,
 * a waiting agent `needs-input`, a stale busy row `idle`. Returns the changes
 * worth an alert, for the main window to raise (chat:awayReport).
 */
export async function reconcileChatStatuses(
  backend: Pick<ChatBackend, 'live'>,
  /**
   * Whose chat sessions: this machine's (null) at launch,
   * a host's when it first connects - a host's agents are not in this
   * machine's list, and a launch that read them as gone set them idle.
   */
  scope: { hostId: string | null } = { hostId: null },
): Promise<{ alerts: AwayChange[]; live: Array<{ sessionId: string; status: ChatStatus }> }> {
  const liveList = await backend.live();
  const live = new Map(liveList.map((l) => [l.sessionId, l.status]));
  const db = await getDb();
  const rows = await db
    .select({ id: agentSessions.id, status: agentSessions.status })
    .from(agentSessions)
    .leftJoin(projects, eq(projects.id, agentSessions.projectId))
    .where(
      and(
        eq(agentSessions.runtime, ACP_RUNTIME),
        scope.hostId === null ? isNull(projects.hostId) : eq(projects.hostId, scope.hostId),
      ),
    );
  const changes = awayChanges(rows, live);
  for (const change of changes) {
    const updated = await db
      .update(agentSessions)
      .set({ status: change.next, updatedAt: sql`now()` })
      // Only from the status it was read in - a write that landed meanwhile wins.
      .where(and(eq(agentSessions.id, change.sessionId), eq(agentSessions.status, change.prev)))
      .returning();
    // Put back at launch, not a turn that ended now (the automations read it as a baseline).
    for (const row of updated)
      broadcastDbChange({ table: 'agent_sessions', type: 'update', row }, { reset: true });
  }
  return { alerts: changes.filter((c) => c.alert), live: liveList };
}

/** The session statuses a chat maps to (the row's 'finished' / 'done' marks are the renderer's). */
const ROW_STATUS: Record<ChatStatus, string> = {
  active: 'active',
  'needs-input': 'needs-input',
  idle: 'idle',
};

/**
 * Write a chat's live status to its row. Never moves an archived session
 * (only the user does), and a turn ending leaves an unseen 'finished' / 'done'
 * mark alone.
 */
export async function writeChatStatus(sessionId: string, status: ChatStatus): Promise<void> {
  const db = await getDb();
  const next = ROW_STATUS[status];
  const keep = status === 'idle' ? ['archived', 'finished', 'done', next] : ['archived', next];
  const rows = await db
    .update(agentSessions)
    .set({ status: next, updatedAt: sql`now()` })
    .where(and(eq(agentSessions.id, sessionId), ...keep.map((s) => ne(agentSessions.status, s))))
    .returning();
  for (const row of rows) broadcastDbChange({ table: 'agent_sessions', type: 'update', row });
}

/** Every chat session and the host its project lives on (null = this machine). */
export async function chatSessionHosts(): Promise<Array<{ id: string; hostId: string | null }>> {
  const db = await getDb();
  return db
    .select({ id: agentSessions.id, hostId: projects.hostId })
    .from(agentSessions)
    .leftJoin(projects, eq(projects.id, agentSessions.projectId))
    .where(eq(agentSessions.runtime, ACP_RUNTIME));
}
