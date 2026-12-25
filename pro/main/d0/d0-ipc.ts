/**
 * The user's side of `d0`: the
 * activity list, Undo and Keep - behind the `agentTools` feature's registrar,
 * from a window only. Undo is the user's: nothing on the socket reaches it.
 */
import type { IpcMainInvokeEvent } from 'electron';
import type { IpcRegistrar } from '@main/pro-ipc';
import { isTrustedSender } from '@main/ipc-util';
import {
  commandOwners,
  keepCommand,
  restoreCommand,
  undoAdd,
  type D0Db,
  type RowBroadcast,
} from './actions/commands';
import {
  existingColumns,
  taskStates,
  undoTaskAdd,
  undoTaskMove,
  type TaskState,
} from './actions/tasks';
import type { DeleteCascade } from '@main/db/delete-cascade';
import type { ActivityLog, D0ActivityEntry } from './d0-activity';

const CHANNELS = ['d0:activityList', 'd0:undo', 'd0:keepCommand'] as const;

/** An entry as a window lists it: whether its Undo still applies. */
export type D0ActivityItem = D0ActivityEntry & { canUndo: boolean };

export type D0IpcDeps = {
  log: ActivityLog;
  db: () => Promise<D0Db>;
  broadcast: RowBroadcast;
  /** Tell every window an entry changed (undone). */
  pushChanged: (entry: D0ActivityEntry) => void;
  /**
   * The delete cascade a removed card's tag links and images go by
   * (pro/main/db/cascade.ts); d0-main.ts always passes it. Without it a card
   * goes alone (the database still cascades its rows; windows are not told).
   */
  cascade?: DeleteCascade;
  trusted?: (event: IpcMainInvokeEvent) => boolean;
};

const ID = /^[0-9a-f-]{8,64}$/i;

const NO_CASCADE: DeleteCascade = async () => ({ deletes: [] });

/** The actor an entry's write was stamped with. */
const actorOf = (entry: D0ActivityEntry): string => `agent:${entry.sessionId}`;

/** The rows an activity list's Undo states are read from (one read each). */
export type UndoRows = {
  /** Every command row's id and who added it (`commandOwners`). */
  commands: ReadonlyMap<string, string | null>;
  /** The cards the entries name (`taskStates`). */
  tasks: ReadonlyMap<string, TaskState>;
  /** Which of the columns the move entries came from still exist (`existingColumns`). */
  columns: ReadonlySet<string>;
};

/**
 * Whether an entry's Undo would still do something: a command add while its
 * row is there and still the agent's (kept or edited = the user's), a
 * remove while its row is gone; a task add while the card is there and
 * still the agent's, a move while the card still sits, not archived, in the
 * column it was moved to and the column it came from is still there.
 */
export function undoAppliesIn(rows: UndoRows, entry: D0ActivityEntry): boolean {
  const undo = entry.undo;
  if (!undo || entry.undoneAt) return false;
  switch (undo.kind) {
    case 'command-add':
      return rows.commands.get(undo.id) === actorOf(entry);
    case 'command-remove':
      return !rows.commands.has(undo.row.id);
    case 'task-add':
      return rows.tasks.get(undo.id)?.addedBy === actorOf(entry);
    case 'task-move': {
      const t = rows.tasks.get(undo.id);
      return (
        !!t && !t.archived && t.columnId === undo.toColumnId && rows.columns.has(undo.from.columnId)
      );
    }
    default:
      return false;
  }
}

/** The task ids a list of entries' Undo names. */
const taskIdsOf = (entries: readonly D0ActivityEntry[]): string[] => [
  ...new Set(
    entries.flatMap((e) =>
      e.undo?.kind === 'task-add' || e.undo?.kind === 'task-move' ? [e.undo.id] : [],
    ),
  ),
];

/** The rows `entries`' Undo states depend on. */
export async function undoRowsFor(
  db: D0Db,
  entries: readonly D0ActivityEntry[],
): Promise<UndoRows> {
  const fromColumns = [
    ...new Set(
      entries.flatMap((e) => (e.undo?.kind === 'task-move' ? [e.undo.from.columnId] : [])),
    ),
  ];
  return {
    commands: await commandOwners(db),
    tasks: await taskStates(db, taskIdsOf(entries)),
    columns: await existingColumns(db, fromColumns),
  };
}

export async function undoApplies(db: D0Db, entry: D0ActivityEntry): Promise<boolean> {
  return undoAppliesIn(await undoRowsFor(db, [entry]), entry);
}

/** Apply an entry's Undo. */
export async function undoEntry(
  deps: Pick<D0IpcDeps, 'log' | 'db' | 'broadcast' | 'pushChanged' | 'cascade'>,
  id: string,
): Promise<{ ok: true } | { error: string; code: string }> {
  const entry = deps.log.find(id);
  if (!entry?.undo) return { error: 'There is nothing to undo.', code: 'EINVAL' };
  if (entry.undoneAt) return { error: 'This was undone already.', code: 'EEXIST' };
  const db = await deps.db();
  const undo = entry.undo;
  const result =
    undo.kind === 'command-add'
      ? await undoAdd(db, deps.broadcast, undo.id, actorOf(entry))
      : undo.kind === 'command-remove'
        ? await restoreCommand(db, deps.broadcast, undo.row)
        : undo.kind === 'task-add'
          ? await undoTaskAdd(
              db,
              deps.broadcast,
              undo.id,
              actorOf(entry),
              deps.cascade ?? NO_CASCADE,
            )
          : await undoTaskMove(db, deps.broadcast, {
              id: undo.id,
              from: undo.from,
              toColumnId: undo.toColumnId,
            });
  if ('error' in result) {
    const message = result.error;
    return { error: message.charAt(0).toUpperCase() + message.slice(1) + '.', code: 'ESTALE' };
  }
  const undone = deps.log.markUndone(id);
  if (undone) deps.pushChanged(undone);
  return { ok: true };
}

export function registerD0Ipc(ipc: IpcRegistrar, deps: D0IpcDeps): () => void {
  const trusted = deps.trusted ?? isTrustedSender;
  // Every entry the log keeps (newest first), each with its Undo state from
  // one read of the rows - an older remove's Undo stays reachable (the list
  // shows the undoable ones first, per project).
  ipc.handle(
    'd0:activityList',
    async (
      event,
      payload?: { projectId?: unknown },
    ): Promise<D0ActivityItem[] | { error: string; code: string }> => {
      if (!trusted(event)) return { error: 'Untrusted sender', code: 'EACCES' };
      const projectId = typeof payload?.projectId === 'string' ? payload.projectId : null;
      const entries = deps.log.list().filter((e) => !projectId || e.projectId === projectId);
      const rows = await undoRowsFor(await deps.db(), entries);
      return entries.map((e) => ({ ...e, canUndo: undoAppliesIn(rows, e) }));
    },
  );
  ipc.handle('d0:undo', async (event, payload: { id?: unknown }) => {
    if (!trusted(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const id = payload?.id;
    if (typeof id !== 'string' || !ID.test(id)) return { error: 'Invalid entry', code: 'EINVAL' };
    return undoEntry(deps, id);
  });
  ipc.handle('d0:keepCommand', async (event, payload: { id?: unknown }) => {
    if (!trusted(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const id = payload?.id;
    if (typeof id !== 'string' || !ID.test(id)) return { error: 'Invalid command', code: 'EINVAL' };
    const row = await keepCommand(await deps.db(), deps.broadcast, id);
    return row ? { ok: true as const } : { error: 'The command is gone.', code: 'ENOENT' };
  });
  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
