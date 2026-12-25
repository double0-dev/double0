/**
 * Who is asking:
 * a token names a terminal; the terminal belongs to one session; the
 * session to one project. An id that names its session (`conversation:`,
 * `setup:`, `commands:` shells, a chat agent's `chat:<sid>`) resolves here; a
 * "+" tab (a bare uuid) asks the window that shows it, and when no window
 * does, its saved layout. Either way the session and project ROWS are then
 * read: a window's answer is a hint, the row is the fact. Pure over its deps.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_IN_PTY =
  /^(?:conversation|setup|commands):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|$)/i;
const CHAT_PTY = /^chat:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The session an id names by itself (eager shells, dock shells, a chat agent), or null. */
export function sessionNamedBy(ptyId: string): string | null {
  const m = SESSION_IN_PTY.exec(ptyId) ?? CHAT_PTY.exec(ptyId);
  return m ? m[1].toLowerCase() : null;
}

/** A request a remote host relayed: the host that runs the terminal. */
export type CallerRelay = { hostId: string; hostLabel: string };

export type D0Caller<W = unknown> = {
  ptyId: string;
  sessionId: string;
  projectId: string;
  /** The project's host, null = this machine. */
  hostId: string | null;
  /** The folder the session runs in (its own, its worktree, else the project's). */
  cwd: string | null;
  /** The windows that show the terminal (or the chat's session), to ask for UI work. */
  windows: W[];
  relay?: CallerRelay;
};

export type SessionRowLike = {
  id: string;
  projectId: string | null;
  rootPath: string | null;
  worktreePath: string | null;
};
export type ProjectRowLike = { id: string; hostId: string | null; path: string | null };

export type CallerDeps<W> = {
  /** The windows that show terminal `ptyId` (a chat agent: those that may show its session). */
  windowsOf: (ptyId: string) => W[];
  /** Ask a window which of its sessions has a tab on `ptyId`; null = none. */
  askSession: (
    win: W,
    ptyId: string,
  ) => Promise<{ sessionId: string; projectId?: string | null } | null>;
  /** The sessions whose saved layout has a tab on `ptyId`. */
  layoutSessionsOf: (ptyId: string) => Promise<string[]>;
  sessionRow: (sessionId: string) => Promise<SessionRowLike | null>;
  projectRow: (projectId: string) => Promise<ProjectRowLike | null>;
};

export type CallerResult<W> =
  { ok: true; caller: D0Caller<W> } | { ok: false; code: 1 | 2 | 3; err: string };

const refuse = <W>(code: 1 | 2 | 3, err: string): CallerResult<W> => ({ ok: false, code, err });

export async function resolveCaller<W>(
  ptyId: string,
  deps: CallerDeps<W>,
  relay?: CallerRelay,
): Promise<CallerResult<W>> {
  const windows = deps.windowsOf(ptyId);
  let sessionId = sessionNamedBy(ptyId);
  let hinted: { projectId?: string | null } | null = null;
  if (!sessionId) {
    if (!UUID.test(ptyId)) return refuse(2, 'this terminal is not one of a session’s tabs');
    for (const w of windows) {
      const answer = await deps.askSession(w, ptyId).catch(() => null);
      if (answer && typeof answer.sessionId === 'string' && UUID.test(answer.sessionId)) {
        sessionId = answer.sessionId.toLowerCase();
        hinted = answer;
        break;
      }
    }
    const saved = await deps.layoutSessionsOf(ptyId).catch(() => [] as string[]);
    if (sessionId) {
      // A window that names another session than the one whose saved tab this
      // is: never trust either.
      if (saved.length > 0 && !saved.some((s) => s.toLowerCase() === sessionId))
        return refuse(2, 'this terminal’s session does not match its saved layout');
    } else if (saved.length === 1) {
      sessionId = saved[0].toLowerCase();
    } else {
      return refuse(
        3,
        'this terminal is not shown in a double0 window and belongs to no saved session',
      );
    }
  }
  const session = await deps.sessionRow(sessionId);
  if (!session) return refuse(1, 'this terminal’s session is gone');
  if (!session.projectId) return refuse(2, 'this session is in no project');
  if (hinted?.projectId && hinted.projectId !== session.projectId)
    return refuse(2, 'this terminal’s session does not match its project');
  const project = await deps.projectRow(session.projectId);
  if (!project) return refuse(1, 'this session’s project is gone');
  // A host can only speak for its own projects: anything
  // running as the user there can mint a token for any terminal of it.
  if (relay && project.hostId !== relay.hostId) return refuse(2, 'not allowed');
  if (!relay && project.hostId) return refuse(2, 'not allowed');
  return {
    ok: true,
    caller: {
      ptyId,
      sessionId,
      projectId: project.id,
      hostId: project.hostId,
      cwd: session.rootPath ?? session.worktreePath ?? project.path,
      windows,
      ...(relay ? { relay } : {}),
    },
  };
}
