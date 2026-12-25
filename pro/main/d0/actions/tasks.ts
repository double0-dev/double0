/**
 * The Tasks board's action layer:
 * list, add and move cards on a project's LOCAL board, written in main with
 * the actor stamped (`tasks.addedBy`), and the user's Undo of each. Only the
 * local board's tables are read or written here - the Jira source (its own
 * tables, reached through the Jira client) is never touched. The board's
 * seed, pick and numbering come from the module the Tasks tool uses
 * (tasks/board-model.ts). Pure over the database handed in (a real PGlite in
 * the test).
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DeleteCascade } from '@main/db/delete-cascade';
import { taskBoards, taskColumns, tasks } from '../../db/schema';
import {
  appendSortOrder,
  columnByName,
  DEFAULT_COLUMNS,
  defaultBoardSeed,
  nextTaskNumber,
  pickDefaultBoard,
} from '../../tasks/board-model';
import { D0_CAPS } from '../d0-limits';
import { hasHiddenInLine, normalizeMultiline } from '../d0-text';
import type { ActionError, Actor, D0Db, RowBroadcast } from './commands';

export type BoardRow = typeof taskBoards.$inferSelect;
export type ColumnRow = typeof taskColumns.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;

/** A project's local board as `d0 tasks` reads it. */
export type BoardView = {
  board: BoardRow;
  /** In board order. */
  columns: ColumnRow[];
  /** Every card, archived included (the numbering counts them). */
  tasks: TaskRow[];
};

/** The project's board (the one the Tasks tool shows), or null before anyone seeded one. */
export async function readBoard(db: D0Db, projectId: string): Promise<BoardView | null> {
  const boards = await db.select().from(taskBoards).where(eq(taskBoards.projectId, projectId));
  const board = pickDefaultBoard(boards);
  if (!board) return null;
  const columns = await db
    .select()
    .from(taskColumns)
    .where(eq(taskColumns.boardId, board.id))
    .orderBy(asc(taskColumns.sortOrder), asc(taskColumns.createdAt));
  const cards = await db
    .select()
    .from(tasks)
    .where(eq(tasks.boardId, board.id))
    .orderBy(asc(tasks.sortOrder), asc(tasks.createdAt));
  return { board, columns, tasks: cards };
}

/** The live (not archived) cards of a board, column by column in board order. */
export function liveCards(view: BoardView): Array<{ task: TaskRow; column: ColumnRow }> {
  const out: Array<{ task: TaskRow; column: ColumnRow }> = [];
  for (const column of view.columns)
    for (const task of view.tasks)
      if (task.columnId === column.id && !task.archivedAt) out.push({ task, column });
  return out;
}

const unknownColumn = (name: string, names: string[], ambiguous: boolean): ActionError => ({
  error: `${ambiguous ? 'several columns are named' : 'no column named'} "${name.trim()}" - the board's columns: ${names.map((n) => `"${n}"`).join(', ') || '(none)'}`,
  code: 1,
});

/** The column a name means on the board (case-insensitive), or the error listing the valid ones. */
export function resolveColumn(view: BoardView, name: string): ColumnRow | ActionError {
  const hit = columnByName(view.columns, name);
  if ('column' in hit) return hit.column;
  return unknownColumn(name, hit.names, hit.error === 'ambiguous');
}

/** Seed the default board (as the Tasks tool does on first open) and say so to every window. */
async function seedBoard(db: D0Db, broadcast: RowBroadcast, projectId: string): Promise<void> {
  const seed = defaultBoardSeed({ projectId, newId: randomUUID });
  const [board] = await db.insert(taskBoards).values(seed.board).returning();
  broadcast({ table: 'task_boards', type: 'insert', row: board });
  for (const values of seed.columns) {
    const [column] = await db.insert(taskColumns).values(values).returning();
    broadcast({ table: 'task_columns', type: 'insert', row: column });
  }
}

/**
 * Put a card on the project's board, attributed to `actor`: in `column`
 * (by its text) or the first one, at its end, numbered max + 1. A project
 * with no board yet gets the default one first. The caller holds the
 * project's write queue, so two adds never number alike; a card the user
 * adds in a window in the same instant can (no unique constraint - checked
 * once after the insert, see below).
 */
export async function addTask(
  db: D0Db,
  broadcast: RowBroadcast,
  input: {
    projectId: string;
    actor: Actor;
    title: string;
    description: string;
    column?: string;
    expired?: () => boolean;
  },
): Promise<{ task: TaskRow; column: ColumnRow; seeded: boolean } | ActionError> {
  const title = input.title.trim();
  if (!title) return { error: 'give the task a title: d0 tasks add <title>', code: 1 };
  if (hasHiddenInLine(title))
    return {
      error:
        'the title has a control character, a line break or an invisible mark - one line of plain text',
      code: 1,
    };
  if (title.length > D0_CAPS.taskTitleChars)
    return { error: `the title is longer than ${D0_CAPS.taskTitleChars} characters`, code: 2 };
  const desc = normalizeMultiline(input.description);
  if ('hidden' in desc)
    return {
      error:
        'the description has a control character or an invisible mark (line breaks and tabs are fine)',
      code: 1,
    };
  const description = desc.text.trim();
  if (description.length > D0_CAPS.taskDescriptionChars)
    return {
      error: `the description is longer than ${D0_CAPS.taskDescriptionChars} characters`,
      code: 2,
    };

  let view = await readBoard(db, input.projectId);
  const seeded = !view;
  if (!view) {
    // A column the default board will not have is refused before the board is made.
    if (input.column !== undefined) {
      const hit = columnByName(
        DEFAULT_COLUMNS.map(([name]) => ({ name })),
        input.column,
      );
      if (!('column' in hit)) return unknownColumn(input.column, hit.names, false);
    }
    if (input.expired?.()) return { error: 'timed out', code: 1 };
    await seedBoard(db, broadcast, input.projectId);
    view = await readBoard(db, input.projectId);
    if (!view) return { error: 'the board could not be created', code: 1 };
  }
  const column =
    input.column !== undefined ? resolveColumn(view, input.column) : (view.columns[0] ?? null);
  if (!column) return { error: 'the board has no columns - the user adds one first', code: 1 };
  if ('error' in column) return column;
  const open = view.tasks.filter((t) => t.addedBy && !t.archivedAt).length;
  if (open >= D0_CAPS.agentTasksPerBoard)
    return {
      error: `the board has ${D0_CAPS.agentTasksPerBoard} cards agents added that the user has not taken up - wait for them`,
      code: 2,
    };
  // Checked once, before the first write: a board just seeded for this card
  // gets its card (stopping between the two would leave an empty board
  // behind with no entry naming it).
  if (!seeded && input.expired?.()) return { error: 'timed out', code: 1 };
  const [row] = await db
    .insert(tasks)
    .values({
      boardId: view.board.id,
      columnId: column.id,
      number: nextTaskNumber(view.tasks),
      title,
      description,
      // A new card runs in its working folder (the Tasks tool's default).
      worktree: false,
      branch: false,
      sortOrder: appendSortOrder(
        view.tasks.filter((t) => t.columnId === column.id && !t.archivedAt),
      ),
      addedBy: input.actor,
    })
    .returning();
  // A card a window added in the same instant may have taken the number (its
  // max + 1 was read from its own copy). Seen now: ours moves on - it is the
  // agent's and a second old, nobody has read its number yet. A window's card
  // that lands after this read keeps the clash.
  const same = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.boardId, view.board.id), eq(tasks.number, row.number)));
  let task = row;
  if (same.some((t) => t.id !== row.id)) {
    const all = await db
      .select({ number: tasks.number })
      .from(tasks)
      .where(eq(tasks.boardId, view.board.id));
    const [renumbered] = await db
      .update(tasks)
      .set({ number: nextTaskNumber(all) })
      .where(eq(tasks.id, row.id))
      .returning();
    task = renumbered ?? row;
  }
  broadcast({ table: 'tasks', type: 'insert', row: task });
  return { task, column, seeded };
}

/** `#12` or `12` → 12; anything else null. */
export function taskNumberOf(arg: string | undefined): number | null {
  const m = /^#?(\d{1,9})$/.exec((arg ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

/** Where a moved card was: what its Undo puts back. */
export type TaskPlace = { columnId: string; sortOrder: number };

/**
 * Move card `#number` to the end of the column named `column`. Archived
 * cards stay put (the user unarchives them); landing in a "Done" column does
 * NOT archive the card's session, as the board does on a drag - archiving a
 * session is never reachable through `d0`.
 */
export async function moveTask(
  db: D0Db,
  broadcast: RowBroadcast,
  input: { projectId: string; number: number; column: string; expired?: () => boolean },
): Promise<
  | { task: TaskRow; from: ColumnRow; to: ColumnRow; fromPlace: TaskPlace; already: boolean }
  | ActionError
> {
  const view = await readBoard(db, input.projectId);
  if (!view)
    return { error: 'the project has no task board yet - `d0 tasks add` makes one', code: 1 };
  const hits = view.tasks.filter((t) => t.number === input.number);
  if (hits.length === 0)
    return { error: `no task #${input.number} on the board - see \`d0 tasks list\``, code: 1 };
  if (hits.length > 1)
    return {
      error: `${hits.length} cards are numbered #${input.number} - the user moves one in the Tasks tool`,
      code: 1,
    };
  const card = hits[0];
  const from = view.columns.find((c) => c.id === card.columnId);
  if (card.archivedAt || !from)
    return { error: `task #${input.number} is archived - the user brings it back first`, code: 1 };
  const to = resolveColumn(view, input.column);
  if ('error' in to) return to;
  const fromPlace = { columnId: from.id, sortOrder: card.sortOrder };
  if (to.id === from.id) return { task: card, from, to, fromPlace, already: true };
  if (input.expired?.()) return { error: 'timed out', code: 1 };
  const [row] = await db
    .update(tasks)
    .set({
      columnId: to.id,
      sortOrder: appendSortOrder(view.tasks.filter((t) => t.columnId === to.id && !t.archivedAt)),
      updatedAt: sql`now()`,
    })
    .where(and(eq(tasks.id, card.id), eq(tasks.columnId, from.id), isNull(tasks.archivedAt)))
    .returning();
  if (!row) return { error: `task #${input.number} changed meanwhile - try again`, code: 1 };
  broadcast({ table: 'tasks', type: 'update', row });
  return { task: row, from, to, fromPlace, already: false };
}

// --- Undo (the user's, through gated IPC - never the socket) -------------------

/**
 * Undo an add: the card goes, while it is there and still the agent's (an
 * edit or a started session made it the user's). Its tag links and images go
 * with it the way a delete from the board takes them (the cascade plan).
 */
export async function undoTaskAdd(
  db: D0Db,
  broadcast: RowBroadcast,
  id: string,
  actor: string,
  cascade: DeleteCascade,
): Promise<{ ok: true } | ActionError> {
  const [row] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.addedBy, actor)));
  if (!row) return { error: 'the task is gone, or the user took it up', code: 1 };
  const plan = await cascade(db, 'tasks', id);
  const gone = await db
    .delete(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.addedBy, actor)))
    .returning({ id: tasks.id });
  if (!gone.length) return { error: 'the task is gone, or the user took it up', code: 1 };
  broadcast({ table: 'tasks', type: 'delete', id });
  for (const doomed of plan.deletes) broadcast({ ...doomed, type: 'delete' });
  for (const changed of (await plan.after?.()) ?? [])
    broadcast({ table: changed.table, type: 'update', row: changed.row });
  return { ok: true };
}

/**
 * Undo a move: the card goes back to where it was, while it still sits in
 * the column the agent moved it to (the user moving it since wins) and the
 * column it came from is still there.
 */
export async function undoTaskMove(
  db: D0Db,
  broadcast: RowBroadcast,
  input: { id: string; from: TaskPlace; toColumnId: string },
): Promise<{ ok: true } | ActionError> {
  const [column] = await db
    .select({ id: taskColumns.id })
    .from(taskColumns)
    .where(eq(taskColumns.id, input.from.columnId));
  if (!column) return { error: 'the column it came from is gone', code: 1 };
  const [row] = await db
    .update(tasks)
    .set({ columnId: input.from.columnId, sortOrder: input.from.sortOrder, updatedAt: sql`now()` })
    .where(
      and(eq(tasks.id, input.id), eq(tasks.columnId, input.toColumnId), isNull(tasks.archivedAt)),
    )
    .returning();
  if (!row) return { error: 'the task moved again since, or is gone', code: 1 };
  broadcast({ table: 'tasks', type: 'update', row });
  return { ok: true };
}

/** What a list of Undo states needs to know of the cards it names (one read). */
export type TaskState = { addedBy: string | null; columnId: string | null; archived: boolean };

export async function taskStates(
  db: D0Db,
  ids: readonly string[],
): Promise<Map<string, TaskState>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: tasks.id,
      addedBy: tasks.addedBy,
      columnId: tasks.columnId,
      archivedAt: tasks.archivedAt,
    })
    .from(tasks)
    .where(inArray(tasks.id, [...ids]));
  return new Map(
    rows.map((r) => [
      r.id,
      { addedBy: r.addedBy ?? null, columnId: r.columnId ?? null, archived: !!r.archivedAt },
    ]),
  );
}

/** Which of `ids` are columns that still exist (one read). */
export async function existingColumns(db: D0Db, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db
    .select({ id: taskColumns.id })
    .from(taskColumns)
    .where(inArray(taskColumns.id, [...ids]));
  return new Set(rows.map((r) => r.id));
}
