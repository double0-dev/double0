/**
 * The saved run commands' action layer:
 * one function per effect, each taking the actor
 * (`agent:<sessionId>`, later `rule:<id>`). Writes happen here, in main - the
 * attribution, the caps and the clash rule are stamped by the side that
 * enforces them, never by a window being told what to write - and reach every
 * window through the same broadcast an IPC write takes. `d0 commands` and
 * the automation rules call the same functions, so a rule cannot do what a command may
 * not. Pure over the database handed in (a real PGlite in the test).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { projects } from '@main/db/schema';
import { projectCommands } from '../../db/schema';
import { D0_CAPS } from '../d0-limits';
import { hasHidden, hasHiddenInLine } from '../d0-text';

export type D0Db = PgAsyncDatabase<PgQueryResultHKT, Record<string, unknown>>;

/** What a write tells every window (db/ipc.ts › broadcastDbChange). */
export type RowBroadcast = (
  change:
    | { table: string; type: 'insert' | 'update'; row: unknown }
    | { table: string; type: 'delete'; id: string },
) => void;

export type CommandRow = typeof projectCommands.$inferSelect;

/** Who acts: an agent's session, or one of the user's rules. */
export type Actor = `agent:${string}` | `rule:${string}`;

export type ActionError = { error: string; code: 1 | 2 };

const TABLE = 'project_commands';

/** A project's commands in the dock's order (insertion). */
export async function listCommands(db: D0Db, projectId: string): Promise<CommandRow[]> {
  return db
    .select()
    .from(projectCommands)
    .where(eq(projectCommands.projectId, projectId))
    .orderBy(asc(projectCommands.sortOrder), asc(projectCommands.createdAt));
}

/** The sortOrder that puts a new row after every row of the project. */
export function nextSortOrder(rows: { sortOrder: number }[]): number {
  return rows.length ? Math.max(...rows.map((r) => r.sortOrder)) + 1 : 0;
}

/**
 * The row a name means: an exact match, else the one match ignoring case.
 * Several rows by one name (the dock allows it) are an error naming them.
 */
export function findByName(rows: CommandRow[], name: string): CommandRow | ActionError {
  const want = name.trim();
  if (!want) return { error: 'name a command - see `d0 commands list`', code: 1 };
  const exact = rows.filter((r) => r.name === want);
  const loose = exact.length
    ? exact
    : rows.filter((r) => r.name.toLowerCase() === want.toLowerCase());
  if (loose.length === 1) return loose[0];
  if (loose.length === 0)
    return { error: `no command named "${want}" - see \`d0 commands list\``, code: 1 };
  return {
    error: `${loose.length} commands are named "${want}" - rename one in the dock`,
    code: 1,
  };
}

const isError = (v: unknown): v is ActionError =>
  typeof v === 'object' && v !== null && typeof (v as ActionError).error === 'string';

export { isError as isActionError };

/**
 * Save a command for the project, attributed to `actor`. A new name only: a
 * clash (ignoring case) is an error naming the existing command - an agent
 * that read a hostile README must not shadow "Dev server".
 */
export async function addCommand(
  db: D0Db,
  broadcast: RowBroadcast,
  input: {
    projectId: string;
    actor: Actor;
    name: string;
    command: string;
    openPreview: boolean;
    /**
     * Names (lower case) of the user's commands an agent removed through `d0`
     * and the user has not restored: `remove` + `add` must not replace a
     * user's command with an agent's text under the same name.
     */
    removedUserNames?: ReadonlySet<string>;
    /** The request's deadline passed (d0-server.ts): write nothing. */
    expired?: () => boolean;
  },
): Promise<CommandRow | ActionError> {
  const name = input.name.trim();
  if (!name) return { error: 'name the command: d0 commands add <name> -- <command>', code: 1 };
  if (name.length > D0_CAPS.nameChars)
    return { error: `the name is longer than ${D0_CAPS.nameChars} characters`, code: 2 };
  if (hasHiddenInLine(name))
    return {
      error: 'the name is one line of plain text (no control or invisible character)',
      code: 1,
    };
  const command = input.command;
  if (!command.trim())
    return { error: 'no command - put it after --, or pipe it with --stdin', code: 1 };
  if (Buffer.byteLength(command, 'utf8') > D0_CAPS.commandBytes)
    return { error: `the command is longer than ${D0_CAPS.commandBytes} bytes`, code: 2 };
  // Shown in full in the dock and in the Keep confirm: it must read as it
  // runs - line breaks and tabs are fine, nothing hidden (d0-text.ts).
  if (hasHidden(command.replace(/\r\n/g, '\n'), { tab: true, newline: true }))
    return {
      error: 'the command has a control or invisible character - put it in a script file',
      code: 1,
    };
  const rows = await listCommands(db, input.projectId);
  if (rows.length >= D0_CAPS.commandsPerProject)
    return {
      error: `the project has ${D0_CAPS.commandsPerProject} commands already - remove one first`,
      code: 2,
    };
  const clash = rows.find((r) => r.name.trim().toLowerCase() === name.toLowerCase());
  if (clash)
    return {
      error: `a command named "${clash.name}" exists already (${clash.command || 'a blank terminal'}) - pick another name`,
      code: 1,
    };
  if (input.removedUserNames?.has(name.toLowerCase()))
    return {
      error: `"${name}" is the name of the user's command removed through d0 - the user can restore it (Undo); pick another name`,
      code: 2,
    };
  if (input.expired?.()) return { error: 'timed out', code: 1 };
  const [row] = await db
    .insert(projectCommands)
    .values({
      projectId: input.projectId,
      name,
      command,
      openPreview: input.openPreview,
      addedBy: input.actor,
      // Last in the dock, like a command the user adds.
      sortOrder: nextSortOrder(rows),
    })
    .returning();
  broadcast({ table: TABLE, type: 'insert', row });
  return row;
}

/** Remove a command by name; the whole row comes back for the Undo. */
export async function removeCommand(
  db: D0Db,
  broadcast: RowBroadcast,
  input: { projectId: string; name: string; expired?: () => boolean },
): Promise<CommandRow | ActionError> {
  const found = findByName(await listCommands(db, input.projectId), input.name);
  if (isError(found)) return found;
  if (input.expired?.()) return { error: 'timed out', code: 1 };
  const gone = await db
    .delete(projectCommands)
    .where(eq(projectCommands.id, found.id))
    .returning({ id: projectCommands.id });
  if (gone.length) broadcast({ table: TABLE, type: 'delete', id: found.id });
  return found;
}

/**
 * The command `run` may start: one the user owns. A row an agent added is
 * inert until the user keeps it - otherwise `add` + `run` would run text the
 * agent's own guard never saw.
 */
export async function runnableCommand(
  db: D0Db,
  input: { projectId: string; name: string },
): Promise<CommandRow | ActionError> {
  const found = findByName(await listCommands(db, input.projectId), input.name);
  if (isError(found)) return found;
  if (found.addedBy)
    return {
      error: `"${found.name}" was added by an agent and the user has not kept it yet - they keep it in the Commands dock`,
      code: 2,
    };
  if (!found.command.trim())
    return { error: `"${found.name}" is a blank terminal: nothing to run`, code: 1 };
  return found;
}

/**
 * The command one of the user's rules may start: the row the
 * rule names, in the rule's project, owned by the user, not blank. Read at
 * the moment the rule fires - a command an agent added (or one the user
 * removed since) never runs unattended.
 */
export async function runnableCommandById(
  db: D0Db,
  input: { projectId: string; id: string },
): Promise<CommandRow | ActionError> {
  const [found] = await db
    .select()
    .from(projectCommands)
    .where(and(eq(projectCommands.id, input.id), eq(projectCommands.projectId, input.projectId)));
  if (!found) return { error: 'its command is gone', code: 1 };
  if (found.addedBy)
    return {
      error: `"${found.name}" was added by an agent and is not kept yet - keep it in the Commands dock`,
      code: 2,
    };
  if (!found.command.trim()) return { error: `"${found.name}" is a blank terminal`, code: 1 };
  return found;
}

/** The user keeps an agent's command: it is theirs from now on. */
export async function keepCommand(
  db: D0Db,
  broadcast: RowBroadcast,
  id: string,
): Promise<CommandRow | null> {
  const [row] = await db
    .update(projectCommands)
    .set({ addedBy: null, updatedAt: sql`now()` })
    .where(eq(projectCommands.id, id))
    .returning();
  if (row) broadcast({ table: TABLE, type: 'update', row });
  return row ?? null;
}

// --- Undo (the user's, through gated IPC - never the socket) -------------------

/**
 * Undo an add: the row goes, while it is still there and still the agent's -
 * once the user kept or edited it (`addedBy` null) it is theirs, and an Undo
 * from the activity list must not delete it.
 */
export async function undoAdd(
  db: D0Db,
  broadcast: RowBroadcast,
  id: string,
  actor: string,
): Promise<{ ok: true } | ActionError> {
  const gone = await db
    .delete(projectCommands)
    .where(and(eq(projectCommands.id, id), eq(projectCommands.addedBy, actor)))
    .returning({ id: projectCommands.id });
  if (!gone.length) return { error: 'the command is gone, or the user kept it', code: 1 };
  broadcast({ table: TABLE, type: 'delete', id });
  return { ok: true };
}

/** A removed row as the log keeps it (dates as ISO text). */
export type RemovedRow = {
  id: string;
  projectId: string;
  name: string;
  command: string;
  openPreview: boolean;
  addedBy: string | null;
  createdAt: string;
};

export function removedRowOf(row: CommandRow): RemovedRow {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    command: row.command,
    openPreview: row.openPreview,
    addedBy: row.addedBy ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

/**
 * Undo a remove: the row comes back as it was (its id and place in the list),
 * while its project is there and nothing took its name meanwhile.
 */
export async function restoreCommand(
  db: D0Db,
  broadcast: RowBroadcast,
  removed: RemovedRow,
): Promise<{ ok: true } | ActionError> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, removed.projectId));
  if (!project) return { error: 'its project is gone', code: 1 };
  const rows = await listCommands(db, removed.projectId);
  if (rows.some((r) => r.id === removed.id))
    return { error: 'the command is back already', code: 1 };
  const name = removed.name.trim().toLowerCase();
  if (name && rows.some((r) => r.name.trim().toLowerCase() === name))
    return { error: `another command is named "${removed.name}" now`, code: 1 };
  const [row] = await db
    .insert(projectCommands)
    .values({
      id: removed.id,
      projectId: removed.projectId,
      name: removed.name,
      command: removed.command,
      openPreview: removed.openPreview,
      addedBy: removed.addedBy,
      createdAt: new Date(removed.createdAt),
    })
    .returning();
  broadcast({ table: TABLE, type: 'insert', row });
  return { ok: true };
}

/** Every command row's id and who added it (one read for a whole list's Undo states). */
export async function commandOwners(db: D0Db): Promise<Map<string, string | null>> {
  const rows = await db
    .select({ id: projectCommands.id, addedBy: projectCommands.addedBy })
    .from(projectCommands);
  return new Map(rows.map((r) => [r.id, r.addedBy ?? null]));
}
