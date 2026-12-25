/**
 * `d0 tasks`: list, add and move
 * cards on the caller's project's LOCAL Tasks board - never the Jira source.
 * Data verbs only: everything is written in main through the action layer,
 * attributed (`addedBy`), logged, and undoable by the user from a window. A
 * project with no board yet gets the default one on the first `add`, as the
 * Tasks tool seeds it on first open.
 */
import type { AgentRequest } from '../../browser/agent-request';
import { isActionError, type D0Db, type RowBroadcast } from '../actions/commands';
import {
  addTask,
  liveCards,
  moveTask,
  readBoard,
  resolveColumn,
  taskNumberOf,
} from '../actions/tasks';
import type { D0ActivityInput } from '../d0-activity';
import type { D0Caller } from '../d0-caller';
import { createKeyedQueue } from '../d0-locks';
import type { HandlerContext } from '../d0-server';
import type { D0Response } from './commands';

export type TasksTools = {
  db: D0Db;
  broadcast: RowBroadcast;
  log: (entry: D0ActivityInput) => void;
};

/**
 * One write at a time per project: the ticket number (max + 1) and the
 * board's seed read before they insert, so two adds racing would number
 * alike or seed two boards.
 */
const projectWrites = createKeyedQueue();

const ok = (out: string): D0Response => ({ code: 0, out });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

/** `#12`, or `-` for a legacy card without a number. */
const label = (n: number): string => (n > 0 ? `#${n}` : '-');

/** An agent's text, quoted and kept to one short line for the log and the toast. */
const quoted = (title: string): string =>
  `"${title.length > 80 ? `${title.slice(0, 79)}…` : title}"`;

export async function handleTasks<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: TasksTools,
  ctx: HandlerContext = { expired: () => false },
): Promise<D0Response> {
  const base = {
    sessionId: caller.sessionId,
    projectId: caller.projectId,
    ptyId: caller.ptyId,
    ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
    ns: 'tasks',
    verb: req.cmd,
  };
  const flag = (name: string): string | undefined => {
    const v = req.flags[name];
    return typeof v === 'string' ? v : undefined;
  };
  switch (req.cmd) {
    case 'list': {
      if (req.args.length) return fail('d0 tasks list takes no words - filter with --column');
      if (req.flags.column === true) return fail('--column needs a column name');
      const view = await readBoard(tools.db, caller.projectId);
      if (!view) return ok('the project has no task board yet - `d0 tasks add <title>` makes one');
      const columnName = flag('column');
      let cards = liveCards(view);
      if (columnName !== undefined) {
        const column = resolveColumn(view, columnName);
        if (isActionError(column)) return fail(column.error, column.code);
        cards = cards.filter((c) => c.column.id === column.id);
      }
      if (req.flags.json === true)
        return ok(
          JSON.stringify(
            cards.map(({ task, column }) => ({
              number: task.number > 0 ? task.number : null,
              column: column.name,
              title: task.title,
              // An agent's description is not read back to agents: it is text
              // no user has looked at, and one agent would hand another its
              // words as the board's. The user's cards
              // keep theirs.
              ...(task.addedBy ? {} : { description: task.description }),
              addedBy: task.addedBy ? 'agent' : 'user',
            })),
            null,
            2,
          ),
        );
      if (cards.length === 0)
        return ok(
          `no tasks${columnName !== undefined ? ' in that column' : ' on the board'} - columns: ${view.columns.map((c) => c.name).join(', ')}`,
        );
      return ok(
        cards
          .map(
            ({ task, column }) =>
              `${label(task.number)}\t${column.name}\t${task.title}${task.addedBy ? '\t(added by an agent)' : ''}`,
          )
          .join('\n'),
      );
    }
    case 'add': {
      const title = req.args.join(' ');
      // A card's title opens the prompt its session starts with: a leading
      // `-` would read as an option of the agent's CLI.
      if (/^\s*-/.test(title))
        return fail('a task title may not start with - (it would read as an option)');
      const flagged = flag('description');
      if (req.flags.description === true) return fail('--description needs its text');
      if (req.flags.column === true) return fail('--column needs a column name');
      const piped = req.rest?.length ? req.rest.join(' ') : undefined;
      if (flagged !== undefined && piped !== undefined)
        return fail('give the description once: --description, or after -- / through --stdin');
      const added = await projectWrites.run(caller.projectId, () =>
        addTask(tools.db, tools.broadcast, {
          projectId: caller.projectId,
          actor: `agent:${caller.sessionId}`,
          title,
          description: flagged ?? piped ?? '',
          column: flag('column'),
          expired: ctx.expired,
        }),
      );
      if (isActionError(added)) return fail(added.error, added.code);
      const { task, column } = added;
      tools.log({
        ...base,
        text: `added the task ${label(task.number)} ${quoted(task.title)} to ${column.name}`,
        undo: { kind: 'task-add', id: task.id },
      });
      return ok(
        `added ${label(task.number)} to ${column.name}: ${task.title}${added.seeded ? '\n(the project had no board: it has the default one now)' : ''}`,
      );
    }
    case 'move': {
      const number = taskNumberOf(req.args[0]);
      const columnName = req.args.slice(1).join(' ');
      if (number === null || !columnName.trim())
        return fail('d0 tasks move <number> <column> - e.g. d0 tasks move 12 Done');
      const moved = await projectWrites.run(caller.projectId, () =>
        moveTask(tools.db, tools.broadcast, {
          projectId: caller.projectId,
          number,
          column: columnName,
          expired: ctx.expired,
        }),
      );
      if (isActionError(moved)) return fail(moved.error, moved.code);
      if (moved.already) return ok(`#${number} is in ${moved.to.name} already`);
      tools.log({
        ...base,
        text: `moved the task #${number} ${quoted(moved.task.title)} to ${moved.to.name}`,
        undo: {
          kind: 'task-move',
          id: moved.task.id,
          from: moved.fromPlace,
          toColumnId: moved.to.id,
        },
      });
      return ok(`moved #${number} from ${moved.from.name} to ${moved.to.name}`);
    }
    default:
      return fail(`unknown command ${req.cmd} - see \`d0 tasks --help\``);
  }
}
