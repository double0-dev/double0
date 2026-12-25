/**
 * The workspace verbs: `d0 open`,
 * `d0 tab new` / `d0 tab output`, `d0 notify`, `d0 sessions` and
 * `d0 servers`. Each acts in the caller's own session (tier 2) or reads its
 * project (tier 1). UI work is asked of a window that shows the session -
 * which places it beside the agent's terminal and never moves the keyboard or
 * brings a window forward; reads and the checks are main's. Every action is
 * logged; nothing here writes project data.
 */
import type { AgentRequest } from '../../browser/agent-request';
import { isOwnedCommand, listProjectSessions, type SessionListRow } from '../actions/workspace';
import type { D0Db } from '../actions/commands';
import type { D0ActivityInput } from '../d0-activity';
import { commandFromRest } from '../d0-args';
import type { D0Caller } from '../d0-caller';
import { D0_CAPS } from '../d0-limits';
import { hasHidden } from '../d0-text';
import { createKeyedQueue } from '../d0-locks';
import type { OpenVerdict } from '../d0-open';
import type { HandlerContext, NamespaceHandler } from '../d0-server';
import type { TabRings } from '../d0-tab-rings';
import type { D0Response } from './commands';

/**
 * What a window answers to a UI ask: done (with a line for the agent, when
 * it did less than asked), or why not (code 3 = no window could).
 */
export type WindowResult = { ok: true; note?: string } | { error: string; code?: 1 | 2 | 3 };

/** The user's answer to "let it open tabs that run commands?"; null = nobody answered. */
export type TabCommandAnswer = 'once' | 'session' | 'no';

/** What the window did with a `d0 notify` (the user's notification settings decide). */
export type NotifyOutcome =
  /** An OS notification went out. */
  | 'shown'
  /** The user is looking at the session: no banner, the toast says it. */
  | 'watched'
  /** The user turned desktop notifications off. */
  | 'off'
  /** A notification for this session went out moments ago. */
  | 'cooldown';

/** One dev server of the session's terminals. */
export type ServerRow = { url: string; ptyId: string };

export type WorkspaceTools<W> = {
  db: D0Db;
  log: (entry: D0ActivityInput) => void;
  /** Whether the caller may open `arg` (d0-open.ts › vetOpen on the session's machine). */
  vetOpen: (caller: D0Caller<W>, arg: string) => Promise<OpenVerdict>;
  /** Ask a window that shows the session to open the file beside the caller's terminal. */
  openFile: (
    caller: D0Caller<W>,
    file: { path: string; line?: number; column?: number },
  ) => Promise<WindowResult>;
  /** Ask a window that shows the session to open a terminal tab under `ptyId`. */
  openTab: (
    caller: D0Caller<W>,
    tab: { ptyId: string; title: string; command: string },
  ) => Promise<WindowResult>;
  /** Ask the user, in a window that shows the session, whether the agent may run `command` in a tab. */
  confirmTabCommand: (caller: D0Caller<W>, command: string) => Promise<TabCommandAnswer | null>;
  /** Hand the text to the user's notifications (a window decides); null = no window answered. */
  notify: (caller: D0Caller<W>, text: string) => Promise<NotifyOutcome | null>;
  rings: TabRings;
  /** Whether main routes terminal `ptyId` now. */
  routed: (ptyId: string) => boolean;
  newPtyId: () => string;
  /** The platform the caller's shells run on (a host's are POSIX). */
  shellPlatform: (caller: D0Caller<W>) => NodeJS.Platform;
  /** The branch checked out in `folder` on the session's machine, or null. */
  branchOf: (folder: string, hostId: string | null) => Promise<string | null>;
  /** The dev servers the session's terminals announced (local ones once seen running). */
  serversOf: (caller: D0Caller<W>) => Promise<ServerRow[]>;
  /** Sessions whose user said "for this session" to tabs that run commands. */
  tabCommandsAllowed: Set<string>;
  /**
   * Sessions whose user said No, until when (ms): asked again inside it,
   * `tab new` with a command is refused without a dialog - an agent looping
   * on a refusal must not pile questions on the user.
   */
  tabCommandsRefused: Map<string, number>;
  /**
   * The host the session's folder belongs to as this machine resolves it
   * (null = this machine) - what a terminal spawned there would run on.
   */
  hostOfFolder: (folder: string) => Promise<string | null>;
  now: () => number;
};

/** How long a No to "tabs that run commands" holds without asking again. */
export const TAB_COMMAND_REFUSAL_MS = 60_000;

const ok = (out: string, err?: string): D0Response => ({ code: 0, out, ...(err ? { err } : {}) });
const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

const NO_WINDOW =
  'no double0 window shows this session - open it there, then run the command again';

/** One `tab new` at a time per session: the live-tab cap reads before it opens. */
const tabOpens = createKeyedQueue();

/** `d0 tab output`'s default and largest `--lines`. */
export const TAB_OUTPUT_LINES = 100;
const TAB_OUTPUT_MAX_LINES = 5000;

// eslint-disable-next-line no-control-regex -- control characters are what it removes
const CONTROL_RUNS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;

/** One line of plain text: control characters and line breaks become spaces. */
export function plainLine(text: string): string {
  return text.replace(CONTROL_RUNS, ' ').replace(/\s+/g, ' ').trim();
}

const baseEntry = <W>(caller: D0Caller<W>, ns: string, verb: string) => ({
  sessionId: caller.sessionId,
  projectId: caller.projectId,
  ptyId: caller.ptyId,
  ...(caller.relay ? { hostLabel: caller.relay.hostLabel } : {}),
  ns,
  verb,
});

/** The tab a `tab output` names: its id, or a prefix of 8+ characters unique among the session's. */
function tabOf(rings: TabRings, sessionId: string, arg: string): string | null {
  const want = arg.trim().toLowerCase();
  if (!want) return null;
  const mine = rings.ofSession(sessionId);
  if (mine.includes(want)) return want;
  if (want.length < 8) return null;
  const hits = mine.filter((id) => id.startsWith(want));
  return hits.length === 1 ? hits[0] : null;
}

async function open<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: WorkspaceTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (req.args.length === 0) return fail('name a file: d0 open <file>[:line[:col]]');
  if (req.args.length > 1)
    return fail('one file at a time (quote a path with spaces): d0 open <file>');
  const verdict = await tools.vetOpen(caller, req.args[0]);
  if (!verdict.ok) return fail(verdict.err, verdict.code);
  if (ctx.expired()) return fail('timed out');
  const file = {
    path: verdict.path,
    ...(verdict.line ? { line: verdict.line } : {}),
    ...(verdict.column ? { column: verdict.column } : {}),
  };
  const result = await tools.openFile(caller, file);
  if ('error' in result) return fail(result.error, result.code ?? 3);
  const where = `${verdict.path}${verdict.line ? `:${verdict.line}` : ''}`;
  tools.log({ ...baseEntry(caller, 'open', 'open'), text: `opened ${where}` });
  return ok(`opened ${where} in an editor tab beside this terminal`, result.note);
}

async function tabNew<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: WorkspaceTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  if (req.args.length > 0)
    return fail('put the command after --: d0 tab new [--title T] -- <command>');
  const command = commandFromRest(req.rest, tools.shellPlatform(caller));
  // A line break hides a second command below the fold; a carriage return
  // or an escape redraws what the user reads; an invisible character makes
  // the text read other than it runs (d0-text.ts). A tab is fine.
  if (hasHidden(command, { tab: true }))
    return fail(
      'the command must be one line of plain text - put a longer one in a script file and run that',
    );
  if (Buffer.byteLength(command, 'utf8') > D0_CAPS.commandBytes)
    return fail(`the command is longer than ${D0_CAPS.commandBytes} bytes`, 2);
  const rawTitle = typeof req.flags.title === 'string' ? plainLine(req.flags.title) : '';
  const title = (rawTitle || (command ? plainLine(command) : 'Terminal')).slice(
    0,
    D0_CAPS.tabTitleChars,
  );
  // The tab spawns in the session's folder: it must resolve to the session's
  // machine, or a host's agent would get a shell on this one (and the other
  // way round). The spawn itself refuses only ids that name a session.
  if (!caller.cwd) return fail('this session has no folder', 2);
  if ((await tools.hostOfFolder(caller.cwd)) !== caller.hostId)
    return fail("this session's folder is not on the machine the session runs on", 2);
  return tabOpens.run(caller.sessionId, async () => {
    const live = tools.rings.liveCount(caller.sessionId, tools.routed);
    if (live >= D0_CAPS.liveTabsPerSession)
      return fail(
        `this session has ${D0_CAPS.liveTabsPerSession} tabs from d0 tab new running - close one first`,
        2,
      );
    // Text the agent supplied runs in a shell double0 starts: the user says
    // so once per session, unless it is a command the user saved themselves
    // - else `d0` is a way around the agent's own
    // permission prompt.
    if (
      command.trim() &&
      !tools.tabCommandsAllowed.has(caller.sessionId) &&
      !(await isOwnedCommand(tools.db, caller.projectId, command))
    ) {
      const refusedUntil = tools.tabCommandsRefused.get(caller.sessionId) ?? 0;
      if (tools.now() < refusedUntil)
        return fail(
          `the user said no to tabs that run commands a moment ago - try again in ${Math.ceil((refusedUntil - tools.now()) / 1000)} s, or ask them`,
          2,
        );
      if (ctx.expired()) return fail('timed out');
      const answer = await tools.confirmTabCommand(caller, command);
      if (answer === null) return fail(NO_WINDOW, 3);
      if (answer === 'no') {
        tools.tabCommandsRefused.set(caller.sessionId, tools.now() + TAB_COMMAND_REFUSAL_MS);
        return fail('the user did not allow this command in a new tab', 2);
      }
      tools.tabCommandsRefused.delete(caller.sessionId);
      if (answer === 'session') tools.tabCommandsAllowed.add(caller.sessionId);
    }
    if (ctx.expired()) return fail('timed out');
    const ptyId = tools.newPtyId();
    // Kept from before the shell spawns, so its first prompt is in it.
    tools.rings.open(ptyId, caller.sessionId);
    const result = await tools.openTab(caller, { ptyId, title, command });
    if ('error' in result) {
      tools.rings.drop(ptyId);
      return fail(result.error, result.code ?? 3);
    }
    tools.log({
      ...baseEntry(caller, 'tab', 'new'),
      text: command ? `opened a tab running: ${plainLine(command).slice(0, 120)}` : 'opened a tab',
    });
    return ok(
      `opened tab ${ptyId}${command ? ' (it runs the command)' : ''}\nread what it prints with: d0 tab output ${ptyId}`,
    );
  });
}

function tabOutput<W>(caller: D0Caller<W>, req: AgentRequest, tools: WorkspaceTools<W>) {
  if (req.args.length !== 1) return fail('name the tab: d0 tab output <tab> [--lines N]');
  const id = tabOf(tools.rings, caller.sessionId, req.args[0]);
  // Only a tab this session opened through `d0 tab new` is readable: never
  // the user's own terminals, never another session's.
  if (!id || !tools.rings.owns(caller.sessionId, id))
    return fail('only a tab this session opened with d0 tab new can be read', 2);
  let lines = TAB_OUTPUT_LINES;
  if (req.flags.lines !== undefined) {
    const n = typeof req.flags.lines === 'string' ? Number(req.flags.lines) : NaN;
    if (!Number.isInteger(n) || n < 1) return fail('--lines takes a whole number above 0');
    lines = Math.min(n, TAB_OUTPUT_MAX_LINES);
  }
  const r = tools.rings.read(id, lines, D0_CAPS.tabOutputChars);
  if (!r) return fail('only a tab this session opened with d0 tab new can be read', 2);
  const notes = [
    r.truncated ? 'older lines left out - ask for more with --lines' : '',
    r.gone ? "the tab's shell has ended" : '',
  ].filter(Boolean);
  return ok(r.text, notes.length ? notes.join('; ') : undefined);
}

async function notify<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: WorkspaceTools<W>,
  ctx: HandlerContext,
): Promise<D0Response> {
  const raw = req.rest?.length ? req.rest.join(' ') : req.args.join(' ');
  const text = plainLine(raw);
  if (!text) return fail('say something: d0 notify "<text>"');
  if (text.length > D0_CAPS.notifyChars)
    return fail(`the text is longer than ${D0_CAPS.notifyChars} characters`, 2);
  if (ctx.expired()) return fail('timed out');
  const outcome = await tools.notify(caller, text);
  if (outcome === null) return fail('no double0 window is open to tell the user', 3);
  tools.log({ ...baseEntry(caller, 'notify', 'notify'), text: `says: ${text}` });
  switch (outcome) {
    case 'shown':
      return ok('the user was notified');
    case 'watched':
      return ok('the user is looking at this session - shown there, no desktop notification');
    case 'off':
      return ok('the user turned desktop notifications off - shown in double0 only');
    case 'cooldown':
      return ok('a notification for this session went out moments ago - shown in double0 only');
  }
}

/** At most this many branch reads at once (a project can list 200 sessions). */
export const BRANCH_READS_AT_ONCE = 8;

/**
 * Each row's branch: one read per (machine, folder) - sessions of a project
 * share its folder - and at most BRANCH_READS_AT_ONCE in flight.
 */
export async function branchesOf(
  rows: readonly Pick<SessionListRow, 'folder' | 'hostId'>[],
  branchOf: (folder: string, hostId: string | null) => Promise<string | null>,
): Promise<(string | null)[]> {
  const keyOf = (r: Pick<SessionListRow, 'folder' | 'hostId'>): string | null =>
    r.folder ? `${r.hostId ?? ''}\0${r.folder}` : null;
  const unique = new Map<string, { folder: string; hostId: string | null }>();
  for (const r of rows) {
    const key = keyOf(r);
    if (key && r.folder && !unique.has(key))
      unique.set(key, { folder: r.folder, hostId: r.hostId });
  }
  const jobs = [...unique.entries()];
  const found = new Map<string, string | null>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const [key, job] = jobs[next++];
      found.set(key, await branchOf(job.folder, job.hostId).catch(() => null));
    }
  };
  await Promise.all(Array.from({ length: Math.min(BRANCH_READS_AT_ONCE, jobs.length) }, worker));
  return rows.map((r) => {
    const key = keyOf(r);
    return key ? (found.get(key) ?? null) : null;
  });
}

/**
 * `read` behind a short cache per (machine, folder): an agent polling
 * `d0 sessions` costs one git run per folder every few seconds, not one a
 * call. A read in flight is shared.
 */
export function cachedBranchReader(
  read: (folder: string, hostId: string | null) => Promise<string | null>,
  opts: { ttlMs?: number; now?: () => number; max?: number } = {},
): (folder: string, hostId: string | null) => Promise<string | null> {
  const ttl = opts.ttlMs ?? 5000;
  const now = opts.now ?? Date.now;
  const max = opts.max ?? 500;
  const cache = new Map<string, { at: number; value: Promise<string | null> }>();
  return (folder, hostId) => {
    const key = `${hostId ?? ''}\0${folder}`;
    const t = now();
    const hit = cache.get(key);
    if (hit && t - hit.at < ttl) return hit.value;
    const value = read(folder, hostId).catch(() => null);
    cache.delete(key);
    cache.set(key, { at: t, value });
    if (cache.size > max) cache.delete(cache.keys().next().value as string);
    return value;
  };
}

/** A status as `d0 sessions` prints it. */
const STATUS_WORDS: Record<string, string> = {
  active: 'working',
  'needs-input': 'waiting',
  idle: 'idle',
  finished: 'finished',
};

async function sessions<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: WorkspaceTools<W>,
): Promise<D0Response> {
  if (req.args.length > 0) return fail('d0 sessions takes no arguments');
  const rows: SessionListRow[] = await listProjectSessions(
    tools.db,
    caller.projectId,
    caller.relay ? { hostId: caller.relay.hostId } : {},
  );
  const branches = await branchesOf(rows, tools.branchOf);
  const list = rows.map((r, i) => ({
    id: r.id,
    short: r.id.slice(0, 8),
    name: r.label,
    status: STATUS_WORDS[r.status] ?? r.status,
    branch: branches[i] ?? null,
    current: r.id === caller.sessionId,
  }));
  if (req.flags.json === true) return ok(JSON.stringify(list, null, 2));
  if (list.length === 0) return ok('no sessions');
  return ok(
    list
      .map(
        (s) =>
          `${s.current ? '*' : ' '} ${s.short}\t${s.status}\t${s.branch ?? '-'}\t${plainLine(s.name)}`,
      )
      .join('\n'),
  );
}

async function servers<W>(
  caller: D0Caller<W>,
  req: AgentRequest,
  tools: WorkspaceTools<W>,
): Promise<D0Response> {
  if (req.args.length > 0) return fail('d0 servers takes no arguments');
  const rows = await tools.serversOf(caller);
  if (req.flags.json === true) return ok(JSON.stringify(rows, null, 2));
  if (rows.length === 0) return ok("no dev servers running in this session's terminals");
  return ok(rows.map((r) => `${r.url}\t(tab ${r.ptyId})`).join('\n'));
}

/** The five namespaces' handlers, over the tools main hands in. */
export function workspaceHandlers<W>(
  tools: () => Promise<WorkspaceTools<W>> | WorkspaceTools<W>,
): Record<'open' | 'tab' | 'notify' | 'sessions' | 'servers', NamespaceHandler<W>> {
  return {
    open: async (caller, req, ctx) => open(caller, req, await tools(), ctx),
    tab: async (caller, req, ctx) => {
      const t = await tools();
      if (req.cmd === 'new') return tabNew(caller, req, t, ctx);
      if (req.cmd === 'output') return tabOutput(caller, req, t);
      return fail(`unknown command ${req.cmd} - see \`d0 tab --help\``);
    },
    notify: async (caller, req, ctx) => notify(caller, req, await tools(), ctx),
    sessions: async (caller, req) => sessions(caller, req, await tools()),
    servers: async (caller, req) => servers(caller, req, await tools()),
  };
}
