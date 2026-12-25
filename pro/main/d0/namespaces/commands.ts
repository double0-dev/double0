/**
 * `d0 commands`: list, add, run
 * and remove the caller's project's saved run commands. Data verbs write in
 * main through the action layer; `run` asks a window that shows the session
 * to start it in the Commands dock (a command already running is shown, never
 * started twice - the dock's rule). Every write is logged, attributed and,
 * for add / remove, undoable by the user.
 */
import type { AgentRequest } from '../../browser/agent-request';
import {
  addCommand,
  isActionError,
  listCommands,
  removeCommand,
  removedRowOf,
  runnableCommand,
  type D0Db,
  type RowBroadcast,
} from '../actions/commands';
import type { D0ActivityInput } from '../d0-activity';
import { commandFromRest } from '../d0-args';
import type { D0Caller } from '../d0-caller';
import { createKeyedQueue } from '../d0-locks';
import type { HandlerContext } from '../d0-server';

export type D0Response = { code: 0 | 1 | 2 | 3; out?: string; err?: string };

/** What a window answers to "run this saved command in the session's dock". */
export type DockRunResult =
  { ptyId: string; already: boolean } | { error: string; code?: 1 | 2 | 3 };

export type CommandsTools<W> = {
  db: D0Db;
  broadcast: RowBroadcast;
  log: (entry: D0ActivityInput) => void;
  /** Ask a window that shows the caller's session to run `cmd` in its dock. */
  runInDock: (
    caller: D0Caller<W>,
    cmd: { id: string; name: string; command: string; openPreview: boolean },
  ) => Promise<DockRunResult>;
  /** The platform the caller's shells run on (a host's are POSIX). */
  shellPlatform: (caller: D0Caller<W>) => NodeJS.Platform;
  /**
   * Names (lower case) of the project's user commands an agent removed
   * through `d0` and the user has not restored (the activity log).
   */
  removedUserNames: (projectId: string) => ReadonlySet<string>;
};

/**
 * One write at a time per project (the clash check and the 200 cap read
 * before they insert), and one run at a time per session and command (two
 * quick runs reached the dock before its shell's first prompt and typed the
 * command twice).
 */
const projectWrites = createKeyedQueue();
const commandRuns = createKeyedQueue();

const ok = (out: string): D0Response => ({ code: 0, out });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

/** The verbs that write project data (tier 3): they spend a write token. */
export const COMMANDS_WRITE_VERBS: ReadonlySet<string> = new Set(['add', 'remove', 'run']);

export async function handleCommands<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: CommandsTools<W>,
  ctx: HandlerContext = { expired: () => false },
): Promise<D0Response> {
  const base = {
    sessionId: caller.sessionId,
    projectId: caller.projectId,
    ptyId: caller.ptyId,
    ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
    ns: 'commands',
    verb: req.cmd,
  };
  const name = req.args.join(' ').trim();
  switch (req.cmd) {
    case 'list': {
      const rows = await listCommands(tools.db, caller.projectId);
      if (req.flags.json === true)
        return ok(
          JSON.stringify(
            rows.map((r) => ({
              name: r.name,
              command: r.command,
              preview: r.openPreview,
              addedBy: r.addedBy ? 'agent' : 'user',
            })),
            null,
            2,
          ),
        );
      if (rows.length === 0)
        return ok('no saved commands in this project - `d0 commands add <name> -- <command>`');
      return ok(
        rows
          .map((r) => {
            const label = r.name || '(no name)';
            const notes = [
              r.openPreview ? 'opens its preview' : '',
              r.addedBy ? 'added by an agent, not kept yet' : '',
            ].filter(Boolean);
            return `${label}\t${r.command || '(blank terminal)'}${notes.length ? `\t(${notes.join('; ')})` : ''}`;
          })
          .join('\n'),
      );
    }
    case 'add': {
      const command = commandFromRest(req.rest, tools.shellPlatform(caller));
      const added = await projectWrites.run(caller.projectId, () =>
        addCommand(tools.db, tools.broadcast, {
          projectId: caller.projectId,
          actor: `agent:${caller.sessionId}`,
          name,
          command,
          openPreview: req.flags.preview === true,
          removedUserNames: tools.removedUserNames(caller.projectId),
          expired: ctx.expired,
        }),
      );
      if (isActionError(added)) return fail(added.error, added.code);
      tools.log({
        ...base,
        text: `added the command "${added.name}"`,
        undo: { kind: 'command-add', id: added.id },
      });
      return ok(
        `saved "${added.name}": ${added.command}\nThe user keeps it in the Commands dock before \`d0 commands run\` starts it.`,
      );
    }
    case 'remove': {
      const removed = await projectWrites.run(caller.projectId, () =>
        removeCommand(tools.db, tools.broadcast, {
          projectId: caller.projectId,
          name,
          expired: ctx.expired,
        }),
      );
      if (isActionError(removed)) return fail(removed.error, removed.code);
      tools.log({
        ...base,
        text: `removed the command "${removed.name}"`,
        undo: { kind: 'command-remove', row: removedRowOf(removed) },
      });
      return ok(`removed "${removed.name}" (the user can undo it)`);
    }
    case 'run': {
      const cmd = await runnableCommand(tools.db, { projectId: caller.projectId, name });
      if (isActionError(cmd)) return fail(cmd.error, cmd.code);
      const result = await commandRuns.run(`${caller.sessionId}\0${cmd.id}`, async () =>
        ctx.expired()
          ? ({ error: 'timed out', code: 1 } as const)
          : tools.runInDock(caller, {
              id: cmd.id,
              name: cmd.name,
              command: cmd.command,
              openPreview: cmd.openPreview,
            }),
      );
      if ('error' in result) return fail(result.error, result.code ?? 3);
      if (result.already) return ok(`"${cmd.name}" is already running (tab ${result.ptyId})`);
      tools.log({ ...base, text: `ran the command "${cmd.name}"` });
      return ok(
        `started "${cmd.name}" in the Commands dock (tab ${result.ptyId}); its output shows there`,
      );
    }
    default:
      return fail(`unknown command ${req.cmd} - see \`d0 commands --help\``);
  }
}
